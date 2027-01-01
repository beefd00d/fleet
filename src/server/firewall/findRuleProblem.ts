import {
  addressFamilies,
  defaultSshPort,
  fleetSshPort,
  readAuditCheck,
  type AddressFamily,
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
  isInTailnet,
  isKnownSource,
  isNetwork,
  overlapsTailnet,
  readNetwork,
  type MachineOfRules,
} from './compareWaysIn';
import { readFleetRules } from './fleetRules';
import { areLoadedAs, canDecideAbout, isOneLine, mayBelongTo } from './loadedRules';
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

export interface KnownRules {
  rules: readonly UfwRule[];
  audit: Audit | null;
  /** The other files of UFW with an open finding. */
  changedFiles: readonly string[];
}

type Target = { id: string; hosting: HostingKind; isCentral: boolean };

/** Loads the files of UFW, so it is only shown when what is in them may count. */
export const reloadCommand = 'sudo ufw reload';

/** How the owner gets a new answer of the central machine, which looks at itself only once an hour. */
export const newAuditAdvice = 'run "sudo systemctl start fleet-audit" on the machine, and then press "Check now"';

export const adviceFor = ({ isCentral }: { isCentral: boolean }) => (isCentral ? newAuditAdvice : 'press "Check now"');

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
    return `Fleet does not know all of ${facts}, so it cannot say whether a command would open SSH or cut you off. To look again, ${adviceFor({ isCentral })}`;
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
  { change, ...known }: { change: RuleChange } & KnownRules,
): string | null {
  const { rules, audit } = known;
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
      ? (findProblemOfReplacing(change, rules) ??
        findProblemOfDeleting(
          { removed: change.remove, before: rules, after },
          { machine, ...readLoadedRules(database, target, known) },
        ))
      : null);
  // To delete a rule loads nothing. Otherwise nobody could take away the second of two rules that open SSH.
  return problem ?? (target.isCentral && change.add.length > 0 ? findProblemOfLoading(after, machine) : null);
}

const isAboutSsh = (rule: UfwRule, { sshPorts }: MachineOfRules) =>
  rule.direction === 'in' && ['any', 'tcp'].includes(rule.protocol) && sshPorts.some((port) => fitsPort(rule, port));

function readLoadedLines(audit: Audit | null, family: AddressFamily): string[] {
  const loaded = audit && readAuditCheck(audit, 'firewall.ufw_loaded');
  return loaded && 'value' in loaded ? (loaded.value[family]?.rules ?? []) : [];
}

interface LoadedRules {
  audit: Audit | null;
  /** Why the files must not be loaded again. */
  reloadProblem: string | null;
  advice: string;
}

const readLoadedRules = (database: Reader, target: Target, known: KnownRules): LoadedRules => ({
  audit: known.audit,
  reloadProblem: findReloadProblem(database, target, known),
  advice: adviceFor(target),
});

/** Why the files do not say what a delete leaves, or null. */
function findDifferenceOfLoaded(
  rules: readonly UfwRule[],
  machine: MachineOfRules,
  { audit, reloadProblem, advice }: LoadedRules,
): string | null {
  const ofSsh = rules.filter((rule) => isAboutSsh(rule, machine));
  const unclear = ofSsh.find((rule) => !isOneLine(rule));
  if (unclear) {
    return `Fleet cannot say whether this rule is loaded as it is saved, so the one that you remove may be all that keeps public SSH closed. Remove this one first: ${describeRule(unclear)}`;
  }
  const isSame = addressFamilies.every((family) =>
    areLoadedAs(
      ofSsh.filter((rule) => rule.family === family),
      family,
      readLoadedLines(audit, family).filter((line) => canDecideAbout(line, family, machine.sshPorts)),
    ),
  );
  return isSame
    ? null
    : `UFW has not loaded its rules about SSH exactly as they are in its files, so this rule may be all that keeps public SSH closed. ${
        reloadProblem ?? `Load the files first with: ${reloadCommand}. After that, ${advice}`
      }`;
}

/** Why a delete could take the last way in, or null. */
function findLostWayIn(
  { before, after }: Record<'before' | 'after', readonly UfwRule[]>,
  machine: MachineOfRules,
  { audit, reloadProblem, advice }: LoadedRules,
): string | null {
  const missing = after.filter(
    (rule) =>
      isLettingIn(rule) &&
      isAboutSsh(rule, machine) &&
      !readLoadedLines(audit, rule.family).some((line) => mayBelongTo(rule, rule.family, line)),
  );
  const difference = compareWaysIn(
    before,
    after.filter((rule) => !missing.includes(rule)),
    machine,
  );
  if (!difference || difference.kind === 'opened') return null;
  const isForTailnet = (rule: UfwRule) =>
    rule.interface_in === tailnetInterface ||
    (!isEverywhere(rule.from_address) && isInTailnet(readNetwork(rule.from_address)));
  const wayIn = missing.find(
    (rule) => fitsPort(rule, difference.port) && isForTailnet(rule) === (difference.kind === 'closed_to_tailnet'),
  );
  const command = reloadProblem === null ? reloadCommand : wayIn && writeLoadCommand(wayIn);
  return [
    `UFW has not loaded ${wayIn ? 'a rule' : 'all the rules'} by which you get in, so without this one you may be locked out${wayIn ? `: ${describeRule(wayIn)}` : ''}.`,
    command ? `Load it first with: ${command}. After that, ${advice}` : reloadProblem,
  ].join(' ');
}

/**
 * Lets in the senders of a rule that is saved already. Until the files are loaded again it comes before the rules that refuse one of these
 * senders. Null for a rule that has more in it, or for one that is not for the owner's own networks.
 */
function writeLoadCommand(rule: UfwRule): string | null {
  const [program, chain] = rule.family === 'ipv6' ? ['ip6tables', 'ufw6-user-input'] : ['iptables', 'ufw-user-input'];
  const isPlain =
    !(rule.to_application ?? rule.from_application ?? rule.interface_out ?? rule.log) &&
    rule.from_port === 'any' &&
    isEverywhere(rule.to_address) &&
    (rule.interface_in === null || rule.interface_in === tailnetInterface) &&
    (rule.to_port === 'any' || /^\d+$/.test(rule.to_port));
  if (!isPlain || (rule.interface_in === null && isEverywhere(rule.from_address))) return null;
  return [
    `sudo ${program} -I ${chain}`,
    ...(rule.interface_in ? [`-i ${rule.interface_in}`] : []),
    ...(isEverywhere(rule.from_address) ? [] : [`-s ${rule.from_address}`]),
    ...(rule.to_port === 'any' && rule.protocol === 'any' ? [] : ['-p tcp']),
    ...(rule.to_port === 'any' ? [] : [`--dport ${rule.to_port}`]),
    '-j ACCEPT',
  ].join(' ');
}

/**
 * Why the owner must not delete these rules, or null. `ufw delete` takes a rule out of what is loaded and leaves the rest of that alone,
 * and what is loaded can differ from the files. `fleet-audit` names every rule that could let SSH in, also behind one that refuses it.
 */
function findProblemOfDeleting(
  { removed, before, after }: Record<'removed' | 'before' | 'after', readonly UfwRule[]>,
  { machine, ...known }: { machine: MachineOfRules } & LoadedRules,
): string | null {
  const ofSsh = removed.filter((rule) => isAboutSsh(rule, machine));
  if (ofSsh.length === 0) return null;
  const lostWayIn = findLostWayIn({ before, after }, machine, known);
  if (lostWayIn || !machine.isLocked || ofSsh.every(isLettingIn)) return lostWayIn;
  const notLoaded = findDifferenceOfLoaded(before, machine, known);
  if (notLoaded) return notLoaded;
  const unexplained = readOpenings(known.audit, machine).find(
    ({ family, rule: line }) => !after.some((rule) => isLettingIn(rule) && mayBelongTo(rule, family, line)),
  );
  return unexplained
    ? `This rule may be all that keeps public SSH closed, because something that is not among the rules of UFW can let it in. Put that right first: ${showText(unexplained.rule)}`
    : null;
}

/** How `fleet-audit` ends an opening that is only in the files. */
const laterMark = 'loaded at the next start';

/** Those for the tailnet and the home network have to stay. */
const readOpenings = (audit: Audit | null, { homeNetwork }: MachineOfRules) => {
  const answer = audit && readAuditCheck(audit, 'firewall.ssh_openings');
  const isKnown = (source: string | null) =>
    source !== null && isNetwork(source) && isKnownSource(readNetwork(source), homeNetwork);
  return answer && 'value' in answer ? answer.value.filter(({ source }) => !isKnown(source)) : [];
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
    between,
    after,
    moved,
    ...known
  }: Record<'between' | 'after', readonly UfwRule[]> & { moved: UfwRule } & KnownRules,
): string | null {
  const { rules, audit } = known;
  const unknown = findUnknownFact(database, target, audit) ?? findUnreadable(rules);
  if (unknown) return unknown;
  const machine = readMachineOfRules(database, target, audit);
  return (
    describeDifference(rules, between, machine) ??
    describeDifference(rules, after, machine) ??
    findProblemOfDeleting(
      { removed: [moved], before: rules, after: between },
      { machine, ...readLoadedRules(database, target, known) },
    ) ??
    findProblemOfLoading(after, machine)
  );
}

/** Why the owner must not load the files of UFW again, or null. */
export function findReloadProblem(
  database: Reader,
  target: Target,
  { rules, audit, changedFiles }: KnownRules,
): string | null {
  const unknown = findUnknownFact(database, target, audit) ?? findUnreadable(rules);
  if (unknown) return unknown;
  if (changedFiles.length > 0) {
    return `Do not load the files of UFW again before the findings about ${changedFiles.join(' and ')} are right. Fleet does not know what is in there, and it can open SSH`;
  }
  const machine = readMachineOfRules(database, target, audit);
  const atNextStart = readOpenings(audit, machine).find(({ rule }) => rule.includes(laterMark));
  if (machine.isLocked && atNextStart) {
    return `Do not load the files of UFW again, because they open SSH. Put this right first: ${showText(atNextStart.rule)}`;
  }
  return (
    findProblemOfLoading(rules, machine) ?? describeDifference(readFleetRules(database, target, true), rules, machine)
  );
}
