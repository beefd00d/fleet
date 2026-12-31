import {
  addressFamilies,
  defaultSshPort,
  fleetSshPort,
  readAuditCheck,
  type Audit,
  type HostingKind,
  type MachineChange,
  type UfwRule,
} from '../../shared';
import { describeRule } from '../checks/judges/firewall';
import type { Reader } from '../database/connection';
import { findNetworkForRoles } from '../machines/homeNetwork';
import { readLockdownState } from '../ssh/lockdownState';
import { compareWaysIn, isKnownSource, overlapsTailnet, readNetwork, type MachineOfRules } from './compareWaysIn';
import { everywhereOf, fitsPort, isLettingIn, markOfRule, ownerComment } from './rules';

type RuleChange = Extract<MachineChange, { type: 'firewall_rules' }>;
type AddedRule = RuleChange['add'][number];

/** UFW makes one rule for each address family that it fits. */
const toUfwRules = ({ action, protocol, port, source }: AddedRule): UfwRule[] =>
  addressFamilies
    .filter((family) => source === null || readNetwork(source).family === family)
    .map((family) => ({
      family,
      action,
      direction: 'in',
      protocol,
      to_address: everywhereOf[family],
      to_port: port ?? 'any',
      to_application: null,
      from_address: source ?? everywhereOf[family],
      from_port: 'any',
      from_application: null,
      interface_in: null,
      interface_out: null,
      log: null,
      comment: ownerComment,
    }));

/** What a rule itself must not say, also where another rule hides it now. */
function findProblemOfAdded(
  { action, protocol, port, source }: AddedRule,
  { isLocked, homeNetwork, sshPorts }: MachineOfRules,
  isCentral: boolean,
): string | null {
  if (action === 'deny') {
    if (source === null)
      return 'This would refuse your tailnet too, over which you get in. What no rule allows is refused already, so remove the rule that lets it in, or name the address to refuse';
    return overlapsTailnet(readNetwork(source))
      ? `${source} has addresses of your tailnet, over which you get in, so this would refuse your tailnet too. Name only addresses outside it`
      : null;
  }
  const opened = protocol === 'udp' ? undefined : sshPorts.find((one) => fitsPort({ to_port: port ?? 'any' }, one));
  if (opened === undefined || (source !== null && isKnownSource(readNetwork(source), homeNetwork))) return null;
  if (isCentral) return 'This rule would open SSH. The installer decides who reaches SSH on this machine';
  return isLocked
    ? `Public SSH is closed on this machine, and this rule would open port ${opened} for SSH again`
    : null;
}

function findProblemOfResult(change: RuleChange, rules: readonly UfwRule[], machine: MachineOfRules): string | null {
  const removed = new Set(change.remove.map(markOfRule));
  const added = change.add.flatMap(toUfwRules);
  const after = [
    ...added.filter((rule) => !isLettingIn(rule)),
    ...rules.filter((rule) => !removed.has(markOfRule(rule))),
    ...added.filter(isLettingIn),
  ];
  const difference = compareWaysIn(rules, after, machine);
  if (!difference) return null;
  const { kind, port, rule } = difference;
  if (kind === 'closed_to_tailnet')
    return `After this change port ${port} would be closed to your tailnet, over which you get in`;
  if (kind === 'closed_to_home') {
    return `After this change port ${port} for SSH would be closed to your home network, which is your way in when Tailscale does not work`;
  }
  const advice = rule
    ? `This rule lets it in, so remove that one first: ${describeRule(rule)}`
    : 'UFW is set to let in what no rule refuses, so put the finding about that right first';
  return `Public SSH is closed on this machine, and after this change port ${port} for SSH would be open to the internet again. ${advice}`;
}

/**
 * Why Fleet does not even ask the machine about a change of the rules, or null. It goes by the last answer of the machine, so the role
 * `firewall_rules` judges again by what is there. For the central machine nothing else does.
 */
export function findRuleProblem(
  database: Reader,
  { id, hosting, isCentral }: { id: string; hosting: HostingKind; isCentral: boolean },
  { change, rules, audit }: { change: RuleChange; rules: readonly UfwRule[]; audit: Audit | null },
): string | null {
  const read = <Name extends Parameters<typeof readAuditCheck>[1]>(name: Name) => {
    const answer = audit && readAuditCheck(audit, name);
    return answer && 'value' in answer ? answer.value : null;
  };
  const machine: MachineOfRules = {
    // Not knowing it must not open SSH.
    isLocked: read('recovery.lockdown')?.locked_down ?? readLockdownState(database, id)?.isLockedDown ?? true,
    homeNetwork: hosting === 'home' ? findNetworkForRoles(database, id).network : null,
    // The installer can give the central machine another port.
    sshPorts: [...new Set([defaultSshPort, fleetSshPort, ...(isCentral ? (read('ssh.settings')?.port ?? []) : [])])],
    letsInByDefault: read('firewall.ufw_settings')?.default_policies.incoming === 'allow',
  };
  for (const rule of change.add) {
    const problem = findProblemOfAdded(rule, machine, isCentral);
    if (problem) return problem;
  }
  return findProblemOfResult(change, rules, machine);
}
