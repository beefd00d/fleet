import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  checkDefinitions,
  homePortsCheckKey,
  isCheckKey,
  ownTaskCheckKeys,
  titleOfFinding,
  type CheckDifference,
  type CheckKey,
  type JsonValue,
} from '../../shared';
import type { Transaction } from '../database/connection';
import { checkResult, expectedState } from '../database/schema';
import { recordEvent } from '../events/events';
import { notify } from '../notifications/notify';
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
import { judges } from './judges';
import { showText, type Subject } from './observation';
import { isOrder, judgeOrder } from './orderOfRules';

type ResultRow = typeof checkResult.$inferSelect;
type ExpectedRow = typeof expectedState.$inferSelect;

/** Those of the machine itself. */
export const checkKeys = Object.keys(checkDefinitions)
  .filter(isCheckKey)
  .filter((key) => !ownTaskCheckKeys.includes(key));
export const quickCheckKeys = checkKeys.filter((key) => 'isQuick' in checkDefinitions[key]);

const mostLines = 10;
const longestLine = 300;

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
  subject: Subject,
  { keys = checkKeys, isSetUp = false }: { keys?: readonly CheckKey[]; isSetUp?: boolean } = {},
) {
  const machineId = subject.machine.id;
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
  const isWithoutFirewall = isFirewallSkipped(subject.machine, [...expectations.values()]);

  for (const key of keys) {
    const previous = results.get(key);
    const expectedRow = expectations.get(key);
    const found = isWithoutFirewall && isFirewallCheck(key) ? null : judges[key](subject);
    if (!found) {
      if (previous) {
        transaction.delete(checkResult).where(eq(checkResult.id, previous.id)).run();
        recordEnd(transaction, { machineId, key, open: previous.differences ?? [] });
      }
      continue;
    }
    const isReviewedNow =
      isSetUp && checkDefinitions[key].appliesFrom === 'reviewed' && found.problem === null && !found.isBlind;
    const known = isReviewedNow
      ? found.items.map(toExpected)
      : adoptOwnChanges(transaction, subject, {
          key,
          previous,
          observation: found,
          expected: readExpected(expectedRow),
        });
    const { observation, expected } =
      key === 'firewall_rules' ? judgeOrder(found, known) : { observation: found, expected: known };
    const before = previous?.differences ?? [];
    const comparison = compare(key, observation, { expected, open: before, now: subject.now });
    // The order is that of the list itself.
    const items = comparison.expected?.filter((entry) => !isOrder(entry)) ?? null;
    saveExpected(transaction, { key, machineId, row: expectedRow, items, isReviewedNow });
    saveResult(transaction, { key, machineId, previous, comparison, now: subject.now });
    const news = listOpened(comparison.differences, before);
    opened.push(...news.map((entry) => ({ ...entry, key })));
    const gone = before.filter(({ id }) => !comparison.differences.some((entry) => entry.id === id));
    recordChange(transaction, { machineId, key, news, gone });
  }
  tellOwner(transaction, subject, listNews(opened, openBefore));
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
    const reason = isReviewedNow ? null : 'There was nothing at the first check';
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
    now,
  }: {
    key: CheckKey;
    machineId: string;
    previous: ResultRow | undefined;
    comparison: ReturnType<typeof compare>;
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
    // An answer that says nothing leaves the list that the owner may be looking at.
    actual:
      isUnread && actual.items.length === 0 && previous ? { ...readActual(previous), problem: actual.problem } : actual,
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

/** One line of a list, short enough for a message. */
const shorten = (text: string) => (text.length > longestLine ? `${text.slice(0, longestLine)}…` : text);
const describe = ({ expected, actual }: CheckDifference) =>
  shorten(actual ?? `not there any more: ${expected ?? 'unknown'}`);
const joinLines = (lines: string[], separator: string) =>
  [...lines.slice(0, mostLines), ...(lines.length > mostLines ? [`and ${lines.length - mostLines} more`] : [])].join(
    separator,
  );

function recordChange(
  transaction: Transaction,
  {
    machineId,
    key,
    news,
    gone,
  }: { machineId: string; key: CheckKey; news: CheckDifference[]; gone: CheckDifference[] },
) {
  const { title } = checkDefinitions[key];
  const record = (message: string) =>
    recordEvent(transaction, { machineId, type: 'check_changed', message, actor: 'fleet' });
  if (news.length > 0) record(`Not as expected, ${titleOfFinding(key)}: ${joinLines(news.map(describe), '; ')}`);
  if (gone.length > 0) record(`As expected again, ${title}: ${joinLines(gone.map(describe), '; ')}`);
}

/** The machine has no such thing any more, or Fleet does not look for it. Nobody knows then that it was repaired. */
function recordEnd(
  transaction: Transaction,
  { machineId, key, open }: { machineId: string; key: CheckKey; open: CheckDifference[] },
) {
  if (open.length === 0) return;
  recordEvent(transaction, {
    machineId,
    type: 'check_changed',
    message: `Not checked any more, ${checkDefinitions[key].title}: ${joinLines(open.map(describe), '; ')}`,
    actor: 'fleet',
  });
}

/** The key for the setup was put there by Fleet itself, and a port of the home is one of the router. */
const notOfBreakIns: readonly CheckKey[] = ['ssh_setup_key', homePortsCheckKey];
const areasOfBreakIns: readonly string[] = ['ssh', 'accounts', 'exposure'];

function tellOwner(transaction: Transaction, { machine, now }: Subject, news: OpenFinding[]) {
  if (news.length === 0) return;
  const name = machine.name ?? machine.providerLabel ?? 'A machine';
  const ids = createHash('sha256')
    .update(JSON.stringify(news.map(({ id, actual }) => [id, actual])))
    .digest('hex');
  const mayBeBreakIn = news.some(
    ({ key }) => !notOfBreakIns.includes(key) && areasOfBreakIns.includes(checkDefinitions[key].area),
  );
  const isAtHome = news.some(({ key }) => key === homePortsCheckKey);
  notify(transaction, {
    dedupeKey: `finding:${machine.id}:${now.toISOString()}:${ids.slice(0, 16)}`,
    kind: 'finding',
    severity: 'critical',
    machineId: machine.id,
    title: `${showText(name)}: ${news.length === 1 ? 'a critical finding' : `${news.length} critical findings`}`,
    body: [
      joinLines(
        news.map((entry) => `${titleOfFinding(entry.key)}: ${describe(entry)}`),
        '\n',
      ),
      ...(mayBeBreakIn ? ['Somebody may have broken in. Look at the machine before you change anything.'] : []),
      ...(isAtHome ? ['Look for a forwarded port or UPnP in the settings of the router.'] : []),
    ].join('\n'),
  });
}
