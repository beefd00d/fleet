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
import { showText } from '../checks/observation';
import type { Reader } from '../database/connection';
import { findNetworkForRoles } from '../machines/homeNetwork';
import { readLockdownState } from '../ssh/lockdownState';
import {
  compareWaysIn,
  isKnownSource,
  isNetwork,
  overlapsTailnet,
  readNetwork,
  type MachineOfRules,
} from './compareWaysIn';
import { readFleetRules } from './fleetRules';
import { isMadeOf, mayBelongTo } from './loadedRules';
import {
  everywhereOf,
  fitsPort,
  fleetComment,
  isEverywhere,
  isLettingIn,
  markOfRule,
  ownerComment,
  tailnetInterface,
} from './rules';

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

/** Why the rules must not become these, or null. */
function describeDifference(before: readonly UfwRule[], after: readonly UfwRule[], machine: MachineOfRules) {
  const difference = compareWaysIn(before, after, machine);
  if (!difference) return null;
  const { kind, port, rule } = difference;
  if (kind === 'closed_to_tailnet')
    return `After this change port ${port} would be closed to your tailnet, over which you get in`;
  if (kind === 'closed_to_home') {
    return `After this change port ${port} for SSH would be closed to your home network, which is your way in when Tailscale does not work`;
  }
  const advice = rule
    ? `This rule lets it in, so remove that one first: ${describeRule(rule)}${rule.comment === fleetComment ? '. It has the comment of Fleet, so the setup takes it away: close public SSH on this machine again' : ''}`
    : 'UFW is set to let in what no rule refuses, so put the finding about that right first';
  return `Public SSH is closed on this machine, and after this change port ${port} for SSH would be open to the internet again. ${advice}`;
}

function applyChange(change: RuleChange, rules: readonly UfwRule[]): UfwRule[] {
  const removed = new Set(change.remove.map(markOfRule));
  const added = change.add.flatMap(toUfwRules);
  return [
    ...added.filter((rule) => !isLettingIn(rule)),
    ...rules.filter((rule) => !removed.has(markOfRule(rule))),
    ...added.filter(isLettingIn),
  ];
}

type Target = { id: string; hosting: HostingKind; isCentral: boolean };

/** How the owner gets a new answer of the central machine, which looks at itself only once an hour. */
export const newAuditAdvice = 'run "sudo systemctl start fleet-audit" on the machine, and then press "Check now"';

const factsForCommands = {
  'firewall.ufw_rules': 'the rules of the firewall',
  'firewall.ufw_loaded': 'what the firewall has loaded',
  'firewall.ssh_openings': 'what lets SSH in',
  'firewall.ufw_settings': 'the settings of UFW',
  'ssh.settings': 'the settings of the SSH server',
} as const;

/** UFW takes a mask such as 255.0.255.0, which is no network. */
function findUnreadable(rules: readonly UfwRule[]): string | null {
  const rule = rules.find((one) =>
    [one.from_address, one.to_address].some((address) => !isEverywhere(address) && !isNetwork(address)),
  );
  return rule
    ? `Fleet cannot read an address in this rule, so it cannot say who would get in. Remove it on the machine first: ${describeRule(rule)}`
    : null;
}

/** Why Fleet cannot judge a command that the owner runs, or null. Nothing on the machine judges it again, so a guess is not enough. */
function findUnknownFact(database: Reader, { id, hosting, isCentral }: Target, audit: Audit | null): string | null {
  const names = Object.keys(factsForCommands) as (keyof typeof factsForCommands)[];
  const unknown = names.filter((name) => !audit || readAuditCheck(audit, name).status !== 'known');
  if (unknown.length > 0) {
    const facts = unknown.map((name) => factsForCommands[name]).join(' and ');
    const advice = isCentral ? newAuditAdvice : 'press "Check now"';
    return `Fleet does not know all of ${facts}, so it cannot say whether a command would open SSH or cut you off. To look again, ${advice}`;
  }
  return hosting === 'home' ? findNetworkForRoles(database, id).problem : null;
}

const refuseEverything = addressFamilies.flatMap((family) =>
  toUfwRules({ action: 'deny', protocol: 'any', port: null, source: everywhereOf[family] }),
);

/**
 * Why UFW must not load these rules from its files, or null. It does that for a command that puts a rule in front, at a place or in another
 * one's stead, and what is loaded now can be better than the files. So nothing in them may open SSH, however it was before.
 */
const findProblemOfLoading = (after: readonly UfwRule[], machine: MachineOfRules) =>
  describeDifference(refuseEverything, after, machine);

function readMachineOfRules(database: Reader, { id, hosting, isCentral }: Target, audit: Audit | null): MachineOfRules {
  const read = <Name extends Parameters<typeof readAuditCheck>[1]>(name: Name) => {
    const answer = audit && readAuditCheck(audit, name);
    return answer && 'value' in answer ? answer.value : null;
  };
  return {
    // Not knowing it must not open SSH.
    isLocked: read('recovery.lockdown')?.locked_down ?? readLockdownState(database, id)?.isLockedDown ?? true,
    homeNetwork: hosting === 'home' ? findNetworkForRoles(database, id).network : null,
    // The installer can give the central machine another port.
    sshPorts: [...new Set([defaultSshPort, fleetSshPort, ...(isCentral ? (read('ssh.settings')?.port ?? []) : [])])],
    letsInByDefault: read('firewall.ufw_settings')?.default_policies.incoming === 'allow',
  };
}

/**
 * Why Fleet does not even ask the machine about a change of the rules, or null. It goes by the last answer of the machine, so the role
 * `firewall_rules` judges again by what is there. For the central machine nothing else does.
 */
export function findRuleProblem(
  database: Reader,
  target: Target,
  { change, rules, audit }: { change: RuleChange; rules: readonly UfwRule[]; audit: Audit | null },
): string | null {
  const unknown = target.isCentral ? findUnknownFact(database, target, audit) : null;
  if (unknown) return unknown;
  const unreadable = findUnreadable(rules);
  if (unreadable) return unreadable;
  const machine = readMachineOfRules(database, target, audit);
  for (const rule of change.add) {
    const problem = findProblemOfAdded(rule, machine, target.isCentral);
    if (problem) return problem;
  }
  const after = applyChange(change, rules);
  const problem =
    describeDifference(rules, after, machine) ??
    (target.isCentral
      ? (findProblemOfReplacing(change, rules) ?? findProblemOfDeleting(change.remove, after, { machine, audit }))
      : null);
  // To delete a rule loads nothing. Otherwise nobody could take away the second of two rules that open SSH.
  return problem ?? (target.isCentral && change.add.length > 0 ? findProblemOfLoading(after, machine) : null);
}

const isAboutSsh = (rule: UfwRule, { sshPorts }: MachineOfRules) =>
  rule.direction === 'in' && ['any', 'tcp'].includes(rule.protocol) && sshPorts.some((port) => fitsPort(rule, port));

/**
 * Why the owner must not delete these rules, or null. `ufw delete` takes a rule out of what is loaded and leaves the rest of that alone,
 * and what is loaded can differ from the files. `fleet-audit` names every rule that could let SSH in, also behind one that refuses it.
 */
function findProblemOfDeleting(
  removed: readonly UfwRule[],
  after: readonly UfwRule[],
  { machine, audit }: { machine: MachineOfRules; audit: Audit | null },
): string | null {
  const ofSsh = removed.filter((rule) => isAboutSsh(rule, machine));
  const openings = readOpenings(audit);
  const unexplained = openings.find(
    ({ family, rule: line }) => !after.some((rule) => isLettingIn(rule) && mayBelongTo(rule, family, line)),
  );
  if (machine.isLocked && unexplained && ofSsh.some((rule) => !isLettingIn(rule))) {
    return `This rule may be all that keeps public SSH closed, because something that is not among the rules of UFW can let it in. Put that right first: ${showText(unexplained.rule)}`;
  }
  const loaded = audit && readAuditCheck(audit, 'firewall.ufw_loaded');
  const linesOf = (family: UfwRule['family']) =>
    loaded && 'value' in loaded ? (loaded.value[family]?.rules ?? []) : [];
  const isTailnetLoaded = (family: UfwRule['family']) =>
    after.some(
      (rule) =>
        rule.interface_in === tailnetInterface &&
        isLettingIn(rule) &&
        linesOf(family).some((line) => isMadeOf(rule, family, line)),
    );
  return ofSsh.some((rule) => isLettingIn(rule) && !isTailnetLoaded(rule.family))
    ? 'The rule that lets your tailnet in is not loaded on this machine, so this one may be your only way in. Put the findings about the loaded rules right first'
    : null;
}

/** How `fleet-audit` ends an opening that is only in the files. */
const laterMark = 'loaded at the next start';

const readOpenings = (audit: Audit | null) => {
  const answer = audit && readAuditCheck(audit, 'firewall.ssh_openings');
  return answer && 'value' in answer ? answer.value : [];
};

/** UFW keeps a rule in its place when only the action is another one, or changes nothing at all. */
function findProblemOfReplacing(change: RuleChange, rules: readonly UfwRule[]): string | null {
  const removed = new Set(change.remove.map(markOfRule));
  const keyOf = (rule: UfwRule) => markOfRule({ ...rule, action: '', comment: '' });
  const added = change.add.flatMap(toUfwRules);
  const other = rules.find(
    (rule) =>
      !removed.has(markOfRule(rule)) && added.some((one) => keyOf(one) === keyOf(rule) && one.action !== rule.action),
  );
  return other
    ? `There is a rule for the same port and sender that does something else, and UFW would not put this one before it. Remove that one first: ${describeRule(other)}`
    : null;
}

/** Why the owner must not put the rules in this order by hand, or null. `between` is what counts while the one that moves is away. */
export function findOrderProblem(
  database: Reader,
  target: Target,
  {
    rules,
    between,
    after,
    moved,
    audit,
  }: Record<'rules' | 'between' | 'after', readonly UfwRule[]> & { moved: UfwRule; audit: Audit | null },
): string | null {
  const unknown = findUnknownFact(database, target, audit) ?? findUnreadable(rules);
  if (unknown) return unknown;
  const machine = readMachineOfRules(database, target, audit);
  return (
    describeDifference(rules, between, machine) ??
    describeDifference(rules, after, machine) ??
    findProblemOfDeleting([moved], between, { machine, audit }) ??
    findProblemOfLoading(after, machine)
  );
}

/** Why the owner must not load the files of UFW again, or null. */
export function findReloadProblem(
  database: Reader,
  target: Target,
  { rules, audit, changedFiles }: { rules: readonly UfwRule[]; audit: Audit | null; changedFiles: readonly string[] },
): string | null {
  const unknown = findUnknownFact(database, target, audit) ?? findUnreadable(rules);
  if (unknown) return unknown;
  if (changedFiles.length > 0) {
    return `Do not load the files of UFW again before the findings about ${changedFiles.join(' and ')} are right. Fleet does not know what is in there, and it can open SSH`;
  }
  const machine = readMachineOfRules(database, target, audit);
  const atNextStart = readOpenings(audit).find(({ rule }) => rule.includes(laterMark));
  if (machine.isLocked && atNextStart) {
    return `Do not load the files of UFW again, because they open SSH. Put this right first: ${showText(atNextStart.rule)}`;
  }
  return (
    findProblemOfLoading(rules, machine) ?? describeDifference(readFleetRules(database, target, true), rules, machine)
  );
}
