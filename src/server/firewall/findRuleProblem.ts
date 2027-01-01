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
import { readSavedAudit } from '../detection/savedAudit';
import { formatMoment } from '../formatMoment';
import { findNetworkForRoles } from '../machines/homeNetwork';
import { readLockdownState } from '../ssh/lockdownState';
import {
  compareWaysIn,
  isKnownSource,
  isNetwork,
  overlapsTailnet,
  readNetwork,
  type Difference,
  type MachineOfRules,
} from './compareWaysIn';
import { findFileOpening, readFilesOf, type Opening } from './findFileOpening';
import { readFleetRules } from './fleetRules';
import { leaveOut, mayBelongTo, readLoadedWays } from './loadedRules';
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

/** While UFW has IPv6 turned off it neither reads nor loads the rules for it, and drops all of it. */
function isUnused(audit: Audit | null, family: AddressFamily): boolean {
  const settings = audit && readAuditCheck(audit, 'firewall.ufw_settings');
  return Boolean(family === 'ipv6' && settings && 'value' in settings && !settings.value.ipv6);
}
const leaveOutUnused = (known: KnownRules): KnownRules => ({
  ...known,
  rules: known.rules.filter(({ family }) => !isUnused(known.audit, family)),
});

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

const minuteMilliseconds = 60_000;
const freshMinutes = 10;

/** The central machine looks at itself once an hour, and a rule can have changed since. */
function findOldAnswer(audit: Audit | null): string | null {
  const seenAt = audit?.generated_at ? new Date(audit.generated_at) : null;
  // A time that is still to come says nothing about the age.
  if (seenAt && Math.abs(Date.now() - seenAt.getTime()) <= freshMinutes * minuteMilliseconds) return null;
  return (
    `Nothing on this machine judges a command again, so Fleet shows one only when the machine has looked at itself in the last ${freshMinutes} minutes` +
    `${seenAt ? `, and it did that at ${formatMoment(seenAt)}` : ''}. First ${newAuditAdvice}`
  );
}

/** UFW takes a mask such as 255.0.255.0, which is no network. */
function findUnreadable(rules: readonly UfwRule[]): string | null {
  const rule = rules.find((one) =>
    [one.from_address, one.to_address].some((address) => !isEverywhere(address) && !isNetwork(address)),
  );
  return rule
    ? `Fleet cannot read an address in this rule, so it cannot say who would get in. Remove it on the machine first: ${describeRule(rule)}`
    : null;
}

/** What the machine says about a file of UFW that it cannot judge, with the line. */
function readReason(audit: Audit | null): string {
  const openings = audit && readAuditCheck(audit, 'firewall.ssh_openings');
  return openings?.status === 'partial' ? ` The machine says: ${showText(openings.problems.join('. '))}.` : '';
}

/** Why Fleet cannot judge a command that the owner runs, or null. Nothing on the machine judges it again, so a guess is not enough. */
export function findUnknownFact(
  database: Reader,
  { id, hosting, isCentral }: Target,
  audit: Audit | null,
): string | null {
  const names = Object.keys(factsForCommands) as (keyof typeof factsForCommands)[];
  const unknown = names.filter((name) => !audit || readAuditCheck(audit, name).status !== 'known');
  if (unknown.length > 0) {
    const facts = unknown.map((name) => factsForCommands[name]).join(' and ');
    return `Fleet does not know all of ${facts}, so it cannot say whether a command would open SSH or cut you off.${readReason(audit)} To look again, ${adviceFor({ isCentral })}`;
  }
  return (
    (isCentral ? findOldAnswer(audit) : null) ?? (hosting === 'home' ? findNetworkForRoles(database, id).problem : null)
  );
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

const fileOf: Readonly<Record<AddressFamily, string>> = {
  ipv4: '/etc/ufw/user.rules',
  ipv6: '/etc/ufw/user6.rules',
};

const defaultsFile = '/etc/default/ufw';

function describeFileOpening(opening: Opening, target: Target): string {
  const files = readFilesOf(opening) ?? fileOf[opening.family];
  // It can be in the file or not, and only the loaded one is known.
  const loadedToo = readFilesOf(opening)
    ? ''
    : ` when it is there, and out of the loaded rules with ${opening.family === 'ipv4' ? 'iptables' : 'ip6tables'} -D`;
  const wayOut =
    files === defaultsFile
      ? `Set DEFAULT_INPUT_POLICY to "DROP" in ${defaultsFile} first`
      : `Take it out of ${files} first, with the line "### tuple ###" before it if that one is for the same port${loadedToo}`;
  return (
    `UFW loads its files again with such a change or with the next start, and this in them would then open SSH to the internet: ` +
    `${showText(opening.rule)}. ${wayOut}. After that, ${adviceFor(target)}`
  );
}

/** The same for lines in the files that are no rules of UFW. */
function findProblemOfOtherLines(
  target: Target,
  after: readonly UfwRule[],
  loaded: readonly UfwRule[],
  { machine, known }: { machine: MachineOfRules; known: KnownRules },
): string | null {
  const gone = known.rules.filter((rule) => !after.includes(rule));
  // The owner deletes the one with the highest number first. That writes only the file of its address family.
  const takenAway = gone.filter(({ family }) => family === gone.at(-1)?.family);
  const opening = findFileOpening(
    readOpenings(known.audit, machine),
    { loaded, before: known.rules, after, takenAway },
    machine,
  );
  return opening && describeFileOpening(opening, target);
}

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
  { change, ...answer }: { change: RuleChange } & KnownRules,
): string | null {
  const known = leaveOutUnused(answer);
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
        findProblemOfDeleting(database, target, { removed: change.remove, after, machine, known }))
      : null);
  // What a delete can load is judged against what is loaded now. Otherwise nobody could take away the second of two rules that open SSH.
  if (problem || !target.isCentral || change.add.length === 0) return problem;
  return (
    findProblemBeforeDeleting(target, change, { machine, known }) ??
    findProblemOfLoading(after, machine) ??
    findProblemOfOtherLines(target, after, refuseEverything, { machine, known })
  );
}

/** The commands add first, so UFW loads its files while the rule that an edit replaces is still in them. */
function findProblemBeforeDeleting(
  target: Target,
  change: RuleChange,
  { machine, known }: { machine: MachineOfRules; known: KnownRules },
): string | null {
  if (change.remove.length === 0) return null;
  const loaded = readLoadedRules(known.audit);
  const between = applyChange({ ...change, remove: [] }, known.rules);
  const problem = describeDifference(loaded, between, machine);
  return problem
    ? `The new rule has to be added before the old one is deleted, and that can make UFW load all its rules from its files again. ${problem}`
    : findProblemOfOtherLines(target, between, loaded, { machine, known });
}

const isAboutSsh = (rule: UfwRule, { sshPorts }: MachineOfRules) =>
  rule.direction === 'in' && ['any', 'tcp'].includes(rule.protocol) && sshPorts.some((port) => fitsPort(rule, port));

function readLoadedLines(audit: Audit | null, family: AddressFamily): string[] {
  const loaded = audit && !isUnused(audit, family) && readAuditCheck(audit, 'firewall.ufw_loaded');
  return loaded && 'value' in loaded ? (loaded.value[family]?.rules ?? []) : [];
}

const readLoadedRules = (audit: Audit | null): UfwRule[] =>
  addressFamilies.flatMap((family) => readLoadedWays(family, readLoadedLines(audit, family)).atLeast);

/** Two rules that are only in the files would each have to go before the other one. */
const wayOutOfTwo = `. If Fleet refuses that too, take the lines of both out of ${fileOf.ipv4} and ${fileOf.ipv6}`;

/** Lets in the tailnet and nobody else. */
const loadTailnetCommands: Readonly<Record<AddressFamily, string>> = {
  ipv4: `sudo iptables -I ufw-user-input -i ${tailnetInterface} -j ACCEPT`,
  ipv6: `sudo ip6tables -I ufw6-user-input -i ${tailnetInterface} -j ACCEPT`,
};

/**
 * Why the owner must not delete these rules, or null. What is loaded can differ from the files, and the versions of UFW differ: those of
 * Ubuntu 24.04 and 26.04 load all rules of both address families from the files with every delete, also with one of a single family, while
 * others only take the line of the rule away. So neither may do harm.
 * `fleet-audit` names what lets SSH in outside of the rules.
 */
function findProblemOfDeleting(
  database: Reader,
  target: Target,
  {
    removed,
    after,
    machine,
    known,
  }: Record<'removed' | 'after', readonly UfwRule[]> & { machine: MachineOfRules; known: KnownRules },
): string | null {
  if (removed.length === 0) return null;
  const loaded = readLoadedRules(known.audit);
  const problemOfFiles = describeDifference(loaded, after, machine);
  if (problemOfFiles) {
    const wayOut = compareWaysIn(loaded, after, machine)?.kind === 'opened' ? wayOutOfTwo : '';
    return `To delete a rule can make UFW load all its rules from its files again. ${problemOfFiles}${wayOut}`;
  }
  // The owner deletes the one with the highest number first, and each delete can load what is still there of the others.
  const gone = known.rules.filter((rule) => !after.includes(rule));
  const isOpenBetween = gone.slice(1).some((_, index) => {
    const deleted = gone.slice(index + 1);
    return describeDifference(
      loaded,
      known.rules.filter((rule) => !deleted.includes(rule)),
      machine,
    );
  });
  if (isOpenBetween) {
    return 'This rule is in the files of UFW more than once, and it is not loaded as it is there. To delete one can make UFW load the others, which opens SSH or cuts you off. Take all its lines out of /etc/ufw/user.rules and /etc/ufw/user6.rules instead, with the line "### tuple ###" before each, and then run: sudo ufw reload';
  }
  const problemOfOtherLines = findProblemOfOtherLines(target, after, loaded, { machine, known });
  if (problemOfOtherLines) return problemOfOtherLines;
  const ofSsh = removed.filter((rule) => isAboutSsh(rule, machine));
  const isOpening = machine.isLocked && ofSsh.some((rule) => !isLettingIn(rule));
  const unexplained = isOpening
    ? readOpenings(known.audit, machine).find(
        ({ family, rule: line }) => !after.some((rule) => isLettingIn(rule) && mayBelongTo(rule, family, line)),
      )
    : undefined;
  if (unexplained) {
    return `This rule may be all that keeps public SSH closed, because something that is not among the rules of UFW can let it in. Put that right first: ${showText(unexplained.rule)}`;
  }
  for (const family of addressFamilies) {
    const lines = readLoadedLines(known.audit, family);
    const present = readLoadedWays(family, lines);
    const left = readLoadedWays(family, leaveOut(ofSsh, family, lines));
    const opened = isOpening ? describeDifference(present.atLeast, left.atMost, machine) : null;
    if (opened) return `${opened}. This goes by the loaded rules, which "sudo ufw show raw" shows`;
    const isLost = (kind: Difference['kind']) =>
      (['atLeast', 'atMost', 'withoutJumps'] as const).some(
        (sure) =>
          compareWaysIn(present[sure], left[sure], {
            ...machine,
            isLocked: false,
            homeNetwork: kind === 'closed_to_home' ? machine.homeNetwork : null,
          })?.kind === kind,
      );
    if (ofSsh.some(isLettingIn) && isLost('closed_to_tailnet')) {
      return `UFW has not loaded the rule that lets your tailnet in, so without this one you may be locked out. Load it first with: ${loadTailnetCommands[family]}. After that, ${adviceFor(target)}`;
    }
    // When the files must not be loaded, this rule can be the reason. The tailnet stays as the way in.
    if (ofSsh.some(isLettingIn) && isLost('closed_to_home') && findReloadProblem(database, target, known) === null) {
      return `UFW has not loaded all the rules that let your home network in. Load them first with: ${reloadCommand}. After that, ${adviceFor(target)}`;
    }
  }
  return null;
}

/** Those for the tailnet and the home network have to stay. */
const readOpenings = (audit: Audit | null, { homeNetwork }: MachineOfRules) => {
  const answer = audit && readAuditCheck(audit, 'firewall.ssh_openings');
  const isKnown = (source: string | null) =>
    source !== null && isNetwork(source) && isKnownSource(readNetwork(source), homeNetwork);
  return answer && 'value' in answer ? answer.value.filter(({ source }) => !isKnown(source)) : [];
};

/** UFW keeps a rule in its place when only the action is another one, or changes nothing at all. */
function findProblemOfReplacing(change: RuleChange, rules: readonly UfwRule[]): string | null {
  const keyOf = (rule: UfwRule) => markOfRule({ ...rule, action: '', comment: '' });
  const added = change.add.flatMap(toUfwRules);
  // Also the one that an edit replaces, because the commands add first.
  const other = rules.find((rule) => added.some((one) => keyOf(one) === keyOf(rule) && one.action !== rule.action));
  return other
    ? `There is a rule for the same port and sender that does something else, and UFW would not put this one before it. Remove that one first: ${describeRule(other)}`
    : null;
}

/** Why the owner must not put the rules in this order by hand, or null. `between` is what counts while the one that moves is away. */
export function findOrderProblem(
  database: Reader,
  target: Target,
  { moved, ...answer }: Record<'between' | 'after', readonly UfwRule[]> & { moved: UfwRule } & KnownRules,
): string | null {
  const known = leaveOutUnused(answer);
  const { rules, audit } = known;
  const [between, after] = [answer.between, answer.after].map(
    (list) => leaveOutUnused({ ...answer, rules: list }).rules,
  ) as [readonly UfwRule[], readonly UfwRule[]];
  const unknown = findUnknownFact(database, target, audit) ?? findUnreadable(rules);
  if (unknown) return unknown;
  const machine = readMachineOfRules(database, target, audit);
  return (
    describeDifference(rules, between, machine) ??
    describeDifference(rules, after, machine) ??
    findProblemOfDeleting(database, target, { removed: [moved], after: between, machine, known }) ??
    findProblemOfLoading(after, machine) ??
    findProblemOfOtherLines(target, after, refuseEverything, { machine, known })
  );
}

/** Why a start of the machine could open SSH, by its last answer, or null. UFW loads its files then. */
export function findStartProblem(database: Reader, target: Target): string | null {
  const audit = readSavedAudit(database, target.id)?.audit ?? null;
  const machine = readMachineOfRules(database, target, audit);
  if (!machine.isLocked || !audit) return null;
  const opening = readOpenings(audit, machine).find(({ widens }) => widens);
  if (opening)
    return `UFW loads its files when the machine starts, and that would open SSH. ${describeFileOpening(opening, target)}`;
  const reason = readReason(audit);
  return reason === ''
    ? null
    : `UFW loads its files when the machine starts, and Fleet cannot tell whether that opens SSH.${reason}`;
}

/** Why the owner must not load the files of UFW again, or null. */
export function findReloadProblem(database: Reader, target: Target, known: KnownRules): string | null {
  const { rules, audit, changedFiles } = leaveOutUnused(known);
  const unknown = findUnknownFact(database, target, audit) ?? findUnreadable(rules);
  if (unknown) return unknown;
  if (changedFiles.length > 0) {
    return `Do not load the files of UFW again before the findings about ${changedFiles.join(' and ')} are right. Fleet does not know what is in there, and it can open SSH`;
  }
  const machine = readMachineOfRules(database, target, audit);
  const atNextStart = readOpenings(audit, machine).find((opening) => readFilesOf(opening) !== null);
  if (machine.isLocked && atNextStart) {
    return `Do not load the files of UFW again, because they open SSH. Put this right first: ${showText(atNextStart.rule)}`;
  }
  return (
    findProblemOfLoading(rules, machine) ??
    describeDifference(
      readFleetRules(database, target, true).filter(({ family }) => !isUnused(audit, family)),
      rules,
      machine,
    )
  );
}
