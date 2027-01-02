import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  checkDefinitions,
  defaultSshPort,
  fleetSshPort,
  homePortsCheckKey,
  isCheckKey,
  ownTaskCheckKeys,
  type CheckDifference,
  type CheckKey,
  type JsonValue,
} from '../../shared';
import type { Transaction } from '../database/connection';
import { checkResult, expectedState } from '../database/schema';
import { recordEvent } from '../events/events';
import { forgetMilliseconds } from '../hardware/hardwareSnapshot';
import { notify } from '../notifications/notify';
import { updatePublicSshHistory } from '../ssh/publicSshHistory';
import { adoptOwnChanges } from './adoptOwnChanges';
import {
  compare,
  listNews,
  listOpened,
  readActual,
  readExpected,
  statusOf,
  toExpected,
  worstOf,
  type ExpectedItem,
  type OpenFinding,
} from './compare';
import { breakInAdvice, isAboutOpenSsh, mayBeBreakIn } from './breakIn';
import { endChecks } from './endChecks';
import { describeEvent, describeFindings, joinLines, type CheckEvent } from './findingText';
import { judges } from './judges';
import { describeNeverClosed, describeNotSeen } from './judges/ssh';
import {
  markOfId,
  portId,
  showText,
  subjectOf,
  unknownToOldAudit,
  type Judge,
  type Observation,
  type Subject,
} from './observation';
import { isOrder, judgeOrder } from './orderOfRules';

type ResultRow = typeof checkResult.$inferSelect;
type ExpectedRow = typeof expectedState.$inferSelect;

/** Those of the machine itself. */
export const checkKeys = Object.keys(checkDefinitions)
  .filter(isCheckKey)
  .filter((key) => !ownTaskCheckKeys.includes(key));
const isQuickKey = (key: string) => isCheckKey(key) && 'isQuick' in checkDefinitions[key];
export const quickCheckKeys = checkKeys.filter(isQuickKey);

/** Fleet did not set up the firewall of a machine that it only monitors, so it is checked only when the owner has said so. */
export const isFirewallSkipped = (
  { manageLevel, isCentral }: Pick<Subject['machine'], 'manageLevel' | 'isCentral'>,
  expectations: readonly Pick<ExpectedRow, 'checkKey' | 'setBy'>[],
) =>
  manageLevel === 'monitor' &&
  !isCentral &&
  !expectations.some(({ checkKey, setBy }) => setBy === 'owner' && isFirewallCheck(checkKey));

const isFirewallCheck = (key: string) => isCheckKey(key) && checkDefinitions[key].area === 'firewall';

/**
 * Judges the machine and saves the results, with one message for everything critical that is new. With `isSetUp` the lists that are there
 * become the expected state: only at the end of the first setup.
 */
export function saveResults(
  transaction: Transaction,
  given: Subject,
  { keys = checkKeys, isSetUp = false }: { keys?: readonly CheckKey[]; isSetUp?: boolean } = {},
) {
  const machineId = given.machine.id;
  const results = new Map(
    transaction
      .select()
      .from(checkResult)
      .where(eq(checkResult.machineId, machineId))
      .all()
      .map((row) => [row.checkKey, row]),
  );
  const expectations = new Map(
    transaction
      .select()
      .from(expectedState)
      .where(eq(expectedState.machineId, machineId))
      .all()
      .map((row) => [row.checkKey, row]),
  );
  const openBefore: OpenFinding[] = [...results.values()].flatMap(({ checkKey, differences }) =>
    isCheckKey(checkKey) ? (differences ?? []).map((entry) => ({ ...entry, key: checkKey })) : [],
  );
  const opened: OpenFinding[] = [];
  const publicSsh = keys.includes('ssh_public_ports') ? judges.ssh_public_ports(given) : null;
  const judged =
    publicSsh && 'items' in publicSsh
      ? updatePublicSshHistory(transaction, given, { found: publicSsh, previous: results.get('ssh_public_ports') })
      : { history: given.publicSsh, isReopened: false };
  const subject: Subject = { ...given, publicSsh: judged.history };
  const isWithoutFirewall = isFirewallSkipped(subject.machine, [...expectations.values()]);

  for (const key of keys) {
    const previous = results.get(key);
    const expectedRow = expectations.get(key);
    const found =
      isWithoutFirewall && isFirewallCheck(key) ? null : settle(judges[key](subject), previous, subject.now);
    if (!found) {
      if (previous) endChecks(transaction, machineId, [key]);
      continue;
    }
    if (found.problem?.includes(unknownToOldAudit)) subject.missedByOldAudit.add(key);
    const isReviewedNow =
      isSetUp && checkDefinitions[key].appliesFrom === 'reviewed' && found.problem === null && !found.isBlind;
    const known = isReviewedNow
      ? found.items.map(toExpected)
      : adoptOwnChanges(transaction, subject, {
          key,
          previous,
          observation: found,
          expected: judged.isReopened ? forgetOpenSsh(key, readExpected(expectedRow)) : readExpected(expectedRow),
        });
    const { observation, expected } =
      key === 'firewall_rules' ? judgeOrder(found, known) : { observation: found, expected: known };
    const open = previous?.differences ?? [];
    const isStillThere = ({ id }: { id: string }) => observation.items.some((item) => item.id === id);
    // One that nobody could look at this time stays as it is.
    const before = judged.isReopened
      ? open.filter((entry) => !isAboutOpenSsh({ key, ...entry }) || !isStillThere(entry))
      : open;
    const comparison = compare(key, observation, { expected, open: before, now: subject.now });
    // The order is that of the list itself.
    const items = comparison.expected?.filter((entry) => !isOrder(entry)) ?? null;
    saveExpected(transaction, { key, machineId, row: expectedRow, items, isReviewedNow });
    // Of a rule that holds everywhere, only what the last answer showed can be accepted. In a list the whole thing is in the value.
    const keepsItems = checkDefinitions[key].appliesFrom === 'reviewed' || !('sections' in subject.audit);
    saveResult(transaction, { key, machineId, previous, comparison, keepsItems, now: subject.now });
    const news = listOpened(comparison.differences, before);
    opened.push(...news.map((entry) => ({ ...entry, key })));
    const gone = before.filter(({ id }) => !comparison.differences.some((entry) => entry.id === id));
    recordChange(transaction, subject, { key, news, gone });
  }
  const told = judged.isReopened ? openBefore.filter((entry) => !isAboutOpenSsh(entry)) : openBefore;
  const news = withoutToldOpenSsh(listNews(opened, told), told, subject);
  tellOwner(transaction, subject, {
    news,
    isFirstCheck: ![...results.keys()].some((key) => !isQuickKey(key)),
  });
}

/**
 * What a thing that is not there means. Where it never was, the check does not apply. Where it was, its absence proves no repair: whoever
 * breaks in could take away a program or file to end a finding. So an open finding stays until the owner accepts it, and the check is unknown.
 */
function settle(found: ReturnType<Judge>, previous: ResultRow | undefined, now: Date): Observation | null {
  if (!found || !('notThere' in found)) return found;
  if (!previous) return null;
  const isForgotten =
    previous.unknownSince !== null && now.getTime() - previous.unknownSince.getTime() > forgetMilliseconds;
  if (!previous.differences?.length && (found.saidBy || isForgotten)) return null;
  return { items: [], problem: found.notThere, notChecked: null, isNotThere: true };
}

function saveExpected(
  transaction: Transaction,
  {
    key,
    machineId,
    row,
    items,
    isReviewedNow,
  }: {
    key: CheckKey;
    machineId: string;
    row: ExpectedRow | undefined;
    items: ExpectedItem[] | null;
    isReviewedNow: boolean;
  },
) {
  if (!items || (!row && items.length === 0 && checkDefinitions[key].appliesFrom === 'always')) return;
  const expected: JsonValue = { items: items.map((item) => ({ ...item })) };
  if (!row) {
    const reason = isReviewedNow ? null : 'Nothing was found at the first check';
    transaction.insert(expectedState).values({ machineId, checkKey: key, expected, setBy: 'setup', reason }).run();
  } else if (isReviewedNow || JSON.stringify(row.expected) !== JSON.stringify(expected)) {
    transaction
      .update(expectedState)
      .set({ expected, ...(isReviewedNow && { setBy: 'setup' as const, reason: null }) })
      .where(eq(expectedState.id, row.id))
      .run();
  }
}

function saveResult(
  transaction: Transaction,
  {
    key,
    machineId,
    previous,
    comparison,
    keepsItems,
    now,
  }: {
    key: CheckKey;
    machineId: string;
    previous: ResultRow | undefined;
    comparison: ReturnType<typeof compare>;
    /** Whether an answer that says nothing leaves the items of the one before. */
    keepsItems: boolean;
    now: Date;
  },
) {
  const { differences, actual } = comparison;
  const status = statusOf(comparison);
  const hasProblem = actual.problem !== null;
  const isUnread = hasProblem && !comparison.hasSeenFinding;
  const severity = worstOf(differences, checkDefinitions[key].severity);
  const values = {
    status,
    severity,
    // The owner may be looking at them.
    actual:
      keepsItems && isUnread && actual.items.length === 0 && previous
        ? {
            ...readActual(previous),
            problem: actual.problem,
            ...(actual.isNotThere && { isNotThere: true }),
          }
        : actual,
    differences,
    firstSeenAt: previous?.status === status ? previous.firstSeenAt : now,
    checkedAt: isUnread && previous ? previous.checkedAt : now,
    unknownSince: hasProblem ? (previous?.unknownSince ?? now) : null,
    lastKnownStatus: isUnread && previous ? (previous.lastKnownStatus ?? previous.status) : null,
    lastKnownSeverity: isUnread && previous ? (previous.lastKnownSeverity ?? previous.severity) : null,
  };
  if (previous) transaction.update(checkResult).set(values).where(eq(checkResult.id, previous.id)).run();
  else
    transaction
      .insert(checkResult)
      .values({ machineId, checkKey: key, ...values })
      .run();
}

function recordChange(
  transaction: Transaction,
  { machine, publicSsh }: Subject,
  { key, news, gone }: { key: CheckKey; news: CheckDifference[]; gone: CheckDifference[] },
) {
  const record = (event: CheckEvent, differences: CheckDifference[]) => {
    if (differences.length === 0) return;
    const message = describeEvent(event, key, differences, publicSsh);
    recordEvent(transaction, { machineId: machine.id, type: 'check_changed', message, actor: 'fleet' });
  };
  record('Not as expected', news);
  record('As expected again', gone);
}

/** What the owner accepted was SSH that was open before it was closed. */
const forgetOpenSsh = (key: CheckKey, expected: ExpectedItem[] | null) =>
  expected?.filter(({ id }) => !isAboutOpenSsh({ key, id })) ?? null;

const setupPorts: readonly number[] = [defaultSshPort, fleetSshPort];

/**
 * While public SSH was never closed, the owner can know from `ssh_listening` that it listens on port 22 before a look from outside reaches it.
 * That look is then no news about the ports of the setup. Every other port is, and so is a port that is open to more than before.
 */
function withoutToldOpenSsh(news: OpenFinding[], openBefore: OpenFinding[], { publicSsh }: Subject): OpenFinding[] {
  const isTold = openBefore.some((entry) => entry.key === 'ssh_listening' && isAboutOpenSsh(entry));
  if (publicSsh !== 'never_closed' || !isTold || openBefore.some(({ key }) => key === 'ssh_public_ports')) return news;
  const isOfSetup = (id: string) => setupPorts.some((port) => subjectOf(id) === portId('tcp', port));
  return news.filter(({ key, id }) => key !== 'ssh_public_ports' || !isOfSetup(id));
}

interface News {
  news: OpenFinding[];
  /** Fleet has no result of this machine yet, except from a quick check. */
  isFirstCheck: boolean;
}

function tellOwner(transaction: Transaction, { machine, now, publicSsh }: Subject, { news, isFirstCheck }: News) {
  if (news.length === 0) return;
  const name = machine.name ?? machine.providerLabel ?? 'A machine';
  const ids = createHash('sha256')
    .update(JSON.stringify(news.map(({ id, actual }) => [id, actual])))
    .digest('hex');
  const lines = [...new Set(news.map(({ key }) => key))].flatMap((key) =>
    describeFindings(
      key,
      news.filter((entry) => entry.key === key),
      publicSsh,
    ),
  );
  const isBreakIn = news.some((entry) => mayBeBreakIn(entry, { history: publicSsh, isFirstCheck }));
  const isOpenSsh = news.some(isAboutOpenSsh);
  const isAtHome = news.some(({ key }) => key === homePortsCheckKey);
  notify(transaction, {
    dedupeKey: `finding:${machine.id}:${now.toISOString()}:${ids.slice(0, 16)}`,
    kind: 'finding',
    severity: 'critical',
    machineId: machine.id,
    title: `${showText(name)}: ${lines.length === 1 ? 'a critical finding' : `${lines.length} critical findings`}`,
    body: [
      joinLines(
        lines.map(({ text }) => text),
        '\n',
      ),
      ...(isOpenSsh && publicSsh === 'never_closed' ? [`${describeNeverClosed(machine)}.`] : []),
      ...(isOpenSsh && publicSsh === 'not_seen' ? [`${describeNotSeen(machine)}.`] : []),
      ...(isBreakIn ? [breakInAdvice] : []),
      ...(isAtHome ? ["Look for port forwarding or UPnP in the router's settings."] : []),
    ].join('\n'),
    findings: news.map(({ key, id, firstSeenAt }) => ({ key, idMark: markOfId(id), firstSeenAt })),
  });
}
