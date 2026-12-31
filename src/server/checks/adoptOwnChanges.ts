import { and, eq, gt, isNotNull } from 'drizzle-orm';
import { readAuditCheck, ufwRuleSchema, type CheckKey, type JobType, type UfwRule } from '../../shared';
import type { Transaction } from '../database/connection';
import { job, type checkResult } from '../database/schema';
import { readFleetRules } from '../firewall/fleetRules';
import { isLettingInByRule, isLogging, isMadeOf, mayBelongTo, readRulesOfLoaded } from '../firewall/loadedRules';
import { jobParametersSchema } from '../jobs/jobParameters';
import { readActual, toExpected, type ExpectedItem } from './compare';
import { isRuleOfUfw, itemOfRule, orderId, orderOfRules, readLoadedText } from './judges/firewall';
import type { ItemOrigin, Observation, ObservedItem, Subject } from './observation';

type ResultRow = typeof checkResult.$inferSelect;

interface OwnChange {
  key: CheckKey;
  origin: ItemOrigin;
  startedAt: Date;
  /** For rules: which ones are its work. Others with the same comment are not. */
  values?: ReadonlySet<string> | undefined;
  /** Rules that the owner took away with it. */
  removed?: readonly UfwRule[];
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

const isSame = (item: { id: string; value: string }) => (other: { id: string; value: string }) =>
  item.id === other.id && item.value === other.value;

/** A thing that a job of Fleet made or took away since the last check is expected. */
export function adoptOwnChanges(
  transaction: Transaction,
  subject: Subject,
  {
    key,
    previous,
    observation,
    expected,
  }: { key: CheckKey; previous: ResultRow | undefined; observation: Observation; expected: ExpectedItem[] | null },
): ExpectedItem[] | null {
  if (!expected || !previous) return expected;
  const fleetRules =
    key === 'firewall_rules'
      ? readFleetRules(transaction, subject.machine, isLocked(subject)).map((rule) => itemOfRule(rule).value)
      : [];
  const changes = transaction
    .select({ type: job.type, parameters: job.parameters, startedAt: job.startedAt })
    .from(job)
    .where(
      and(
        eq(job.machineId, subject.machine.id),
        // One that failed was undone or can have changed nothing, and then nothing here is its work.
        eq(job.status, 'succeeded'),
        isNotNull(job.startedAt),
        gt(job.finishedAt, previous.checkedAt),
      ),
    )
    .all()
    .flatMap(({ startedAt, ...row }) => (startedAt ? listOwnChanges({ ...row, startedAt }, new Set(fleetRules)) : []))
    .filter((change) => change.key === key);
  if (changes.length === 0) return expected;
  const { items, problem } = observation;
  // What was a finding before the job is not its work, and only the owner ends it. A check while it ran can have found its work already.
  const wasOpen = ({ id }: { id: string }, { startedAt }: OwnChange) =>
    (previous.differences ?? []).some((entry) => entry.id === id && new Date(entry.firstSeenAt) < startedAt);
  const isThere = ({ id }: { id: string }) => items.some((item) => item.id === id);
  const isWorkOf = (item: ObservedItem) => (change: OwnChange) =>
    item.origin === change.origin && (!change.values || change.values.has(item.value)) && !wasOpen(item, change);
  const own = items.filter((item) => changes.some(isWorkOf(item)));
  const isTakenAway = (entry: ExpectedItem) =>
    problem === null &&
    !isThere(entry) &&
    changes.some(
      ({ origin, values, removed }) => entry.origin === origin && removed === undefined && !values?.has(entry.value),
    );
  const adopted = [
    ...expected.filter((entry) => !own.some(({ id }) => id === entry.id) && !isTakenAway(entry)),
    ...own.map(toExpected),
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

/** What is loaded, and the order, follow the rules. */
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
  // Adding and taking away rules changes the order as a whole, but not that of the rules which were there and stay.
  const isOld = (item: { id: string; value: string }) =>
    before.some(isSame(item)) && (wasThere.some(isSame(item)) || !own.some(isSame(item)));
  const old = items.filter((item) => isRuleOfUfw(item) && isOld(item));
  const sequence = before.filter((entry) => isRuleOfUfw(entry) && old.some(isSame(entry)));
  const hasSameOrder = old.every((item, place) => sequence[place]?.id === item.id);
  const isOrderOpen = changes.every((change) => wasOpen({ id: orderId }, change));
  return hasSameOrder && !isOrderOpen ? takeOrder(withLoaded, items) : withLoaded;
}

/** Makes the order in which the rules are now the expected one. */
export function takeOrder(expected: readonly ExpectedItem[], items: readonly { id: string; value: string }[]) {
  const places = new Map(items.map(({ id }, place) => [id, place]));
  const placeOf = ({ id }: ExpectedItem) => places.get(id) ?? items.length;
  const rules = expected.filter(isRuleOfUfw).sort((first, second) => placeOf(first) - placeOf(second));
  const order = orderOfRules(items.filter((item) => rules.some(isSame(item))).map(({ value }) => value));
  return [
    ...rules,
    ...expected.filter((entry) => !isRuleOfUfw(entry) && entry.id !== orderId),
    ...(order ? [order] : []),
  ];
}

/** A rule that is a finding itself says nothing about the order of the others, which would then be a second finding about the same. */
export function judgeOrderOfExpected(observation: Observation, expected: readonly ExpectedItem[] | null): Observation {
  if (!expected) return observation;
  const { items } = observation;
  const present = items.filter((item) => isRuleOfUfw(item) && expected.some(isSame(item)));
  const order = orderOfRules(present.map(({ value }) => value));
  return {
    ...observation,
    items: items.flatMap((item) => (item.id !== orderId ? [item] : order ? [{ ...item, ...order }] : [])),
  };
}
