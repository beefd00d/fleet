import { and, eq, gt, isNotNull } from 'drizzle-orm';
import { defaultSshPort, readAuditCheck, ufwRuleSchema, type CheckKey, type JobType, type UfwRule } from '../../shared';
import { markReviewed } from './reviewLists';
import type { Transaction } from '../database/connection';
import { job, jobStep, type checkResult } from '../database/schema';
import { mayAnswerOnWebPorts, readFleetRules } from '../firewall/fleetRules';
import { isLettingInByRule, isLogging, isMadeOf, mayBelongTo, readRulesOfLoaded } from '../firewall/loadedRules';
import { jobParametersSchema } from '../jobs/jobParameters';
import { readActual, toExpected, type ExpectedItem } from './compare';
import { itemOfRule, readLoadedText } from './judges/firewall';
import type { ItemOrigin, Observation, ObservedItem, Subject } from './observation';
import { isRuleOfUfw, isSame, placeRules } from './orderOfRules';
import { listDokployChanges } from './dokployChanges';
import { adoptOwnFiles } from './ownFirewallFiles';

type ResultRow = typeof checkResult.$inferSelect;

interface OwnChange {
  key: CheckKey;
  /** None for what anybody could have made. Then `values` has to name it. */
  origin: ItemOrigin | undefined;
  startedAt: Date;
  /** For rules: which ones are its work. Others with the same comment are not. */
  values?: ReadonlySet<string> | undefined;
  /** Rules that the owner took away with it. */
  removed?: readonly UfwRule[];
  /** It can only have taken these away, and brought nothing. */
  takesOnly?: ReadonlySet<string>;
  /** Runs the role `firewall`, which also sets the level of logging, and takes away its own rules that are not in its list. */
  isWholeFirewall?: boolean;
}

/** These bring their own keys and users. Only things that show by themselves that Fleet made them. */
const setupKeys: readonly CheckKey[] = ['ssh_keys', 'accounts_logins', 'accounts_sudo'];
const setupTypes: readonly string[] = ['set_up_machine', 'set_up_proxmox_node'] satisfies JobType[];
const firewallTypes: readonly string[] = [...setupTypes, 'lock_down_machine' satisfies JobType];
/** Only these make the change in their parameters. `preview_change` has the same ones, and only looks. */
const changingTypes: readonly string[] = ['fix_check', 'change_firewall'] satisfies JobType[];

const addsRule = 'Adds the rule ';

/**
 * What a job may bring into the expected state: what it made, confirmed and says that it made. Somebody else can change the machine
 * while it runs, and can write any comment.
 */
function listOwnChanges(
  { type, parameters, startedAt }: Pick<typeof job.$inferSelect, 'type' | 'parameters'> & { startedAt: Date },
  fleetRules: ReadonlySet<string>,
): OwnChange[] {
  const wholeFirewall: OwnChange = {
    key: 'firewall_rules',
    origin: 'fleet',
    startedAt,
    values: fleetRules,
    isWholeFirewall: true,
  };
  if (firewallTypes.includes(type)) {
    const others = setupTypes.includes(type) ? setupKeys : [];
    // The firewall of a Proxmox node is another one, whose rules Fleet does not know here.
    const firewall = type === 'set_up_proxmox_node' ? { ...wholeFirewall, values: undefined } : wholeFirewall;
    return [firewall, ...others.map((key): OwnChange => ({ key, origin: 'fleet', startedAt }))];
  }
  if (!changingTypes.includes(type)) return [];
  const { change, preview } = jobParametersSchema.safeParse(parameters).data ?? {};
  if (change?.type === 'role') return change.tag === 'firewall' ? [wholeFirewall] : [];
  if (change?.type !== 'firewall_rules') return [];
  // The machine writes a rule in the preview as the check does.
  const added = (preview?.changes ?? []).filter((text) => text.startsWith(addsRule));
  return [
    {
      key: 'firewall_rules',
      origin: 'fleet owner',
      startedAt,
      values: new Set(added.map((text) => text.slice(addsRule.length))),
      removed: change.remove,
    },
  ];
}

function readRules({ audit }: Subject): UfwRule[] {
  if ('problem' in audit) return [];
  const answer = readAuditCheck(audit, 'firewall.ufw_rules');
  return 'value' in answer ? answer.value.rules.flatMap((rule) => ufwRuleSchema.safeParse(rule).data ?? []) : [];
}

/** Without an answer the list with fewer rules counts, so that nothing opens unseen. */
function isLocked({ audit }: Subject): boolean {
  const answer = 'problem' in audit ? null : readAuditCheck(audit, 'recovery.lockdown');
  return answer === null || !('value' in answer) || answer.value.locked_down;
}

/** The installer can give the central machine another one. */
function readSshPort({ audit, machine }: Subject): number | undefined {
  if (!machine.isCentral || 'problem' in audit) return undefined;
  const answer = readAuditCheck(audit, 'ssh.settings');
  return 'value' in answer ? answer.value.port.find((port) => port !== defaultSshPort) : undefined;
}

/**
 * The lockdown of the central machine, which no job does, so the mark on the machine is the evidence. It covers only Fleet's own rules for
 * public SSH that are gone, as Fleet knows them: a mark that somebody forged can hide that SSH was closed, and nothing that opens.
 */
function listLockdownOfInstaller(transaction: Transaction, subject: Subject): OwnChange[] {
  const { machine, audit, now } = subject;
  const answer = 'problem' in audit ? null : readAuditCheck(audit, 'recovery.lockdown');
  if (!machine.isCentral || !answer || !('value' in answer) || !answer.value.locked_down) return [];
  const [open, locked] = [false, true].map((isLockedDown) => readFleetRules(transaction, machine, isLockedDown));
  const stays = new Set(locked?.map((rule) => itemOfRule(rule).value));
  const sshPort = readSshPort(subject);
  const takesOnly = new Set(
    (open ?? [])
      .filter((rule) => !stays.has(itemOfRule(rule).value))
      .flatMap((rule) => [rule, ...(sshPort ? [{ ...rule, to_port: String(sshPort) }] : [])])
      .map((rule) => itemOfRule(rule).value)
      .filter((value) => !stays.has(value)),
  );
  return [{ key: 'firewall_rules', origin: 'fleet', startedAt: now, values: new Set(), takesOnly }];
}

/** Whether the job made the machine a server of Dokploy. A setup can have skipped that step. */
const hasPrepared = (transaction: Transaction, jobId: string): boolean =>
  transaction
    .select({ id: jobStep.id })
    .from(jobStep)
    .where(and(eq(jobStep.jobId, jobId), eq(jobStep.key, 'dokploy'), eq(jobStep.status, 'succeeded')))
    .get() !== undefined;

/** A thing that a job of Fleet made or took away since the last check is expected. */
export function adoptOwnChanges(
  transaction: Transaction,
  subject: Subject,
  {
    key,
    previous,
    observation,
    expected: saved,
  }: { key: CheckKey; previous: ResultRow | undefined; observation: Observation; expected: ExpectedItem[] | null },
): ExpectedItem[] | null {
  if (!saved || !previous) return saved;
  const expected =
    key === 'firewall_rules'
      ? adoptOwnFiles(saved, observation.items, {
          templates: subject.firewallTemplates,
          open: previous.differences ?? [],
          isLocked: isLocked(subject),
          isWeb: mayAnswerOnWebPorts(transaction, subject.machine),
          isCentral: subject.machine.isCentral,
          sshPort: readSshPort(subject),
        })
      : saved;
  const fleetRules =
    key === 'firewall_rules'
      ? readFleetRules(transaction, subject.machine, isLocked(subject)).map((rule) => itemOfRule(rule).value)
      : [];
  // A look from outside can come long after the job, such as the first one over IPv6.
  const isSeenLate = key === 'exposure_from_outside';
  const changes = transaction
    .select({ id: job.id, type: job.type, parameters: job.parameters, startedAt: job.startedAt })
    .from(job)
    .where(
      and(
        eq(job.machineId, subject.machine.id),
        // One that failed was undone or can have changed nothing, and then nothing here is its work.
        eq(job.status, 'succeeded'),
        isNotNull(job.startedAt),
        ...(isSeenLate ? [] : [gt(job.finishedAt, previous.checkedAt)]),
      ),
    )
    .all()
    .flatMap(({ id, startedAt, ...row }): OwnChange[] => {
      if (!startedAt) return [];
      const ofDokploy = hasPrepared(transaction, id) ? listDokployChanges(transaction, subject) : [];
      return [
        ...listOwnChanges({ ...row, startedAt }, new Set(fleetRules)),
        // `removed` is empty, so that nothing else without an origin counts as taken away by it.
        ...ofDokploy.map((change): OwnChange => ({ ...change, origin: undefined, startedAt, removed: [] })),
      ];
    })
    .concat(listLockdownOfInstaller(transaction, subject))
    .filter((change) => change.key === key);
  if (changes.length === 0) return expected;
  const { items, problem } = observation;
  // What was a finding before the job is not its work, and only the owner ends it. A check while it ran can have found its work already.
  const wasOpen = ({ id }: { id: string }, { startedAt }: OwnChange) =>
    (previous.differences ?? []).some(
      (entry) => entry.id === id && (entry.isRejected || new Date(entry.firstSeenAt) < startedAt),
    );
  const isThere = ({ id }: { id: string }) => items.some((item) => item.id === id);
  const isWorkOf = (item: ObservedItem) => (change: OwnChange) =>
    item.origin === change.origin && (!change.values || change.values.has(item.value)) && !wasOpen(item, change);
  const own = items.filter((item) => changes.some(isWorkOf(item)));
  const isTakenAway = (entry: ExpectedItem) =>
    problem === null &&
    !isThere(entry) &&
    changes.some(
      ({ origin, values, removed, takesOnly }) =>
        entry.origin === origin &&
        removed === undefined &&
        (takesOnly ? takesOnly.has(entry.value) : !values?.has(entry.value)),
    );
  const adopted = [
    ...expected.filter((entry) => !own.some(({ id }) => id === entry.id) && !isTakenAway(entry)),
    ...own.map((item) => markReviewed(key, toExpected(item))),
  ];
  if (key !== 'firewall_rules' || problem !== null) return adopted;
  return adoptLoaded(adopted, {
    changes,
    own,
    items,
    before: expected,
    // Fleet's rules that were there already are not the work of this job.
    wasThere: readActual(previous).items,
    rules: readRules(subject),
    takenAway: expected.filter(isTakenAway),
    wasOpen,
  });
}

/** What is loaded follows the rules, and so does the place of a new one. */
function adoptLoaded(
  adopted: ExpectedItem[],
  {
    changes,
    own,
    items,
    before,
    wasThere,
    rules,
    takenAway,
    wasOpen,
  }: {
    changes: readonly OwnChange[];
    own: readonly ObservedItem[];
    items: readonly ObservedItem[];
    before: readonly ExpectedItem[];
    wasThere: readonly { id: string; value: string }[];
    rules: readonly UfwRule[];
    takenAway: readonly ExpectedItem[];
    wasOpen: (item: { id: string }, change: OwnChange) => boolean;
  },
): ExpectedItem[] {
  const isOwnRule = (rule: UfwRule) => own.some(isSame(itemOfRule(rule)));
  const ownRules = rules.filter(isOwnRule);
  const removed = changes.flatMap((change) => change.removed ?? []);
  const hasWholeFirewall = changes.some(({ isWholeFirewall }) => isWholeFirewall);
  const isThere = ({ id }: { id: string }) => items.some((item) => item.id === id);

  const isLoadedByChange = (item: ObservedItem) => {
    const loaded = readLoadedText(item.value);
    if (!loaded) return false;
    return changes.some(
      (change) =>
        !wasOpen(item, change) &&
        (ownRules.some((rule) => isMadeOf(rule, loaded.family, loaded.line)) ||
          (change.isWholeFirewall && isLogging(loaded.line))),
    );
  };
  const isUnloadedByChange = (entry: ExpectedItem) => {
    const loaded = readLoadedText(entry.value);
    if (!loaded || isThere(entry)) return false;
    return (
      removed.some((rule) => mayBelongTo(rule, loaded.family, loaded.line)) ||
      readRulesOfLoaded(loaded.family, loaded.line, 'fleet').some((rule) => takenAway.some(isSame(itemOfRule(rule)))) ||
      (hasWholeFirewall && (isLogging(loaded.line) || isLettingInByRule(loaded.line)))
    );
  };
  const loaded = items.filter((item) => isLoadedByChange(item) && !adopted.some(isSame(item)));
  const withLoaded = [
    ...adopted.filter((entry) => !isUnloadedByChange(entry) && !loaded.some(({ id }) => id === entry.id)),
    ...loaded.map(toExpected),
  ];
  // A rule that was there already keeps its expected place, also one of Fleet, because this job did not move it.
  const isOld = (item: { id: string; value: string }) =>
    before.some(isSame(item)) && (wasThere.some(isSame(item)) || !own.some(isSame(item)));
  const present = withLoaded.filter(isRuleOfUfw);
  const old = before.filter((entry) => present.some(isSame(entry)) && isOld(entry));
  const added = present.filter((entry) => !old.some(isSame(entry)));
  return [...placeRules(old, added, items), ...withLoaded.filter((entry) => !isRuleOfUfw(entry))];
}
