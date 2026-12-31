import { eq } from 'drizzle-orm';
import {
  addressFamilies,
  defaultSshPort,
  fleetSshPort,
  publicWebRoles,
  type HostingKind,
  type UfwRule,
} from '../../shared';
import type { Reader } from '../database/connection';
import { machineRole, role } from '../database/schema';
import { findNetworkForRoles } from '../machines/homeNetwork';
import { readMainRoleCode } from '../machines/mainRole';
import { everywhereOf, fleetComment, tailnetInterface } from './rules';

type Parts = Partial<Pick<UfwRule, 'protocol' | 'to_port' | 'from_address' | 'interface_in'>>;

/**
 * The rules that the role `firewall` wants on a machine, as `firewall_rules` in its `vars/main.yml`. A test compares both. The comment `fleet`
 * alone does not make a rule Fleet's, because anybody on the machine can write it.
 */
export function listFleetRules({
  isLocked,
  hosting,
  homeNetwork,
  roleCodes,
}: {
  isLocked: boolean;
  hosting: HostingKind;
  homeNetwork: string | null;
  roleCodes: readonly string[];
}): UfwRule[] {
  const tcp = (port: number | string): Parts => ({ protocol: 'tcp', to_port: String(port) });
  const isAtHome = hosting === 'home';
  const isWeb = !isAtHome && roleCodes.some((code) => publicWebRoles.includes(code));
  const sshPorts = [defaultSshPort, fleetSshPort];
  const forBoth: Parts[] = [
    { interface_in: tailnetInterface },
    ...(isLocked ? [] : sshPorts.map(tcp)),
    ...(isWeb ? [tcp(80), tcp(443), { protocol: 'udp', to_port: '443' }] : []),
  ];
  const forHome = isAtHome && homeNetwork ? sshPorts.map((port) => ({ ...tcp(port), from_address: homeNetwork })) : [];
  const toRule = (family: UfwRule['family'], parts: Parts): UfwRule => ({
    family,
    action: 'allow',
    direction: 'in',
    protocol: 'any',
    to_address: everywhereOf[family],
    to_port: 'any',
    to_application: null,
    from_address: everywhereOf[family],
    from_port: 'any',
    from_application: null,
    interface_in: null,
    interface_out: null,
    log: null,
    comment: fleetComment,
    ...parts,
  });
  return [
    ...addressFamilies.flatMap((family) => forBoth.map((parts) => toRule(family, parts))),
    // The home network that Fleet knows is always one of IPv4.
    ...forHome.map((parts) => toRule('ipv4', parts)),
  ];
}

export function readFleetRules(
  database: Reader,
  { id, hosting }: { id: string; hosting: HostingKind },
  isLocked: boolean,
): UfwRule[] {
  const others = database
    .select({ code: role.code })
    .from(machineRole)
    .innerJoin(role, eq(machineRole.roleId, role.id))
    .where(eq(machineRole.machineId, id))
    .all();
  return listFleetRules({
    isLocked,
    hosting,
    homeNetwork: hosting === 'home' ? findNetworkForRoles(database, id).network : null,
    roleCodes: [readMainRoleCode(database, id) ?? '', ...others.map(({ code }) => code)],
  });
}
