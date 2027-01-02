import { and, eq } from 'drizzle-orm';
import {
  checkDefinitions,
  type ChangeResult,
  type CheckAcceptance,
  type CheckDifference,
  rejectedText,
} from '../../shared';
import type { Database } from '../database/connection';
import { checkResult, expectedState, machine } from '../database/schema';
import { recordEvent } from '../events/events';
import { readPublicSshHistory } from '../ssh/publicSshHistory';
import { isFirewallLeftOut, readCheckActions } from './checkActions';
import { readActual, worstOf, type Actual, type ExpectedItem } from './compare';
import { markOf } from './observation';
import { describeFindings, joinLines, reviewedLists } from './findingText';
import { isOrder, isRuleOfUfw, isSame, placeRules } from './orderOfRules';
import {
  findItemsToReview,
  markOfItem,
  markOfList,
  markReviewed,
  readSetUpMachines,
  readWithReview,
} from './reviewLists';

const changedMeanwhile =
  'This changed after the page was loaded, so nothing was accepted. Review the current findings and choose again';
const notChecked = 'Fleet does not currently check this machine, so there is nothing to accept';
const nothingToAccept = 'This check has not found anything that you could accept';
const notLeftOut = "Fleet already checks this machine's firewall, or does not check this machine at all";

export const markOfDifference = ({ id, actual, state }: Pick<CheckDifference, 'id' | 'actual' | 'state'>) =>
  markOf(id, state === undefined ? actual : JSON.stringify([actual, state]));

type Target = Pick<CheckAcceptance, 'machineId' | 'checkKey'>;
const findRow = (table: typeof checkResult | typeof expectedState, { machineId, checkKey }: Target) =>
  and(eq(table.machineId, machineId), eq(table.checkKey, checkKey));

/**
 * **This is expected**: takes what the owner saw into the expected state, and nothing else. What was found after the page was loaded stays
 * open, and something that changed meanwhile stops all of it. What the owner says is not expected in a list becomes a finding, which has
 * **Fix it**.
 */
export function acceptCheck(database: Database, acceptance: CheckAcceptance, actor: string): ChangeResult {
  const { machineId, checkKey, reason } = acceptance;
  const seen = new Set(acceptance.seen);
  const unexpected = new Set(acceptance.unexpected);
  const definition = checkDefinitions[checkKey];
  return database.transaction(
    (transaction): ChangeResult => {
      if (!readCheckActions(transaction).isShown(machineId, checkKey)) return { ok: false, problem: notChecked };
      const row = transaction.select().from(checkResult).where(findRow(checkResult, acceptance)).get();
      if (!row) return { ok: false, problem: 'Fleet no longer has a result for this check' };
      const actual = readActual(row);
      let open = row.differences ?? [];
      const expectedRow = transaction.select().from(expectedState).where(findRow(expectedState, acceptance)).get();
      const setUpMachines = readSetUpMachines(transaction);
      const known = readWithReview(checkKey, expectedRow, setUpMachines);
      const toReview = findItemsToReview(checkKey, actual, expectedRow, setUpMachines);
      let items: ExpectedItem[];
      let message: string;
      if (!actual.isReviewed && !toReview) return { ok: false, problem: nothingToAccept };
      if (toReview && (!actual.isReviewed || seen.has(markOfList(toReview)))) {
        const isRejected = (item: ExpectedItem) => unexpected.has(markOfItem(item));
        const rejected = toReview.filter(isRejected);
        if (seen.size !== 1 || !seen.has(markOfList(toReview)) || unexpected.size > rejected.length)
          return { ok: false, problem: changedMeanwhile };
        const reviewed = toReview.filter((item) => !isRejected(item));
        const isReviewedNow = ({ id }: ExpectedItem) => toReview.some((item) => item.id === id);
        items = [
          ...(actual.isReviewed ? (known ?? []).filter((item) => !isReviewedNow(item)) : []),
          ...reviewed.map((item) => markReviewed(checkKey, item)),
        ];
        // What could not be read completely can still be there.
        const isThere = ({ id }: ExpectedItem) =>
          actual.problem !== null || actual.items.some((item) => item.id === id);
        const added = rejected.filter((item) => isThere(item) && !open.some(({ id }) => id === item.id));
        // One whose value changed since the setup is a finding already.
        const reject = (entry: CheckDifference): CheckDifference =>
          entry.isRejected || !rejected.some(({ id }) => id === entry.id)
            ? entry
            : {
                ...entry,
                isRejected: true,
                hasChangedSinceReview: true,
                meaning: `${rejectedText} ${entry.meaning}`,
              };
        open = [
          ...open.map(reject),
          ...added.map(({ id, value, state, harm, answeredAt }) => ({
            id,
            severity: definition.severity,
            expected: null,
            actual: value,
            firstSeenAt: new Date().toISOString(),
            ...(state && { state }),
            ...(harm && { harm }),
            ...(answeredAt && { answeredAt }),
            isRejected: true,
            meaning: rejectedText,
          })),
        ];
        const textOf = (list: ExpectedItem[]) => shortList(list.map(({ value }) => value));
        message =
          rejected.length > 0
            ? `Reviewed: ${reviewedLists[checkKey] ?? definition.title}. Not expected: ${textOf(rejected)}${reviewed.length > 0 ? `. Expected: ${textOf(reviewed)}` : ''}`
            : `Accepted as expected: ${definition.title}: ${textOf(reviewed)}`;
      } else {
        const chosen = open.filter((entry) => seen.has(markOfDifference(entry)));
        if (chosen.length !== seen.size || unexpected.size > 0) return { ok: false, problem: changedMeanwhile };
        const present = actual.items.filter(isIn(chosen));
        items = [
          ...(known ?? []).filter(({ id }) => !chosen.some((entry) => entry.id === id)),
          ...present.map((item) => markReviewed(checkKey, item)),
        ];
        if (checkKey === 'firewall_rules') items = orderAccepted(items, known ?? [], actual, present.some(isOrder));
        const lines = describeFindings(checkKey, chosen, readPublicSshHistory(transaction, machineId));
        message = `Accepted as expected: ${joinLines(
          lines.map(({ text }) => text),
          '; ',
        )}`;
      }
      // The owner says that it is gone. Should it come back with the same fault, that is a new finding.
      const isGone = actual.isReviewed && Boolean(actual.isNotThere);
      if (!isGone) {
        const expected = { items: items.map((item) => ({ ...item })) };
        transaction
          .insert(expectedState)
          .values({ machineId, checkKey, expected, setBy: 'owner', reason })
          .onConflictDoUpdate({
            target: [expectedState.machineId, expectedState.checkKey],
            set: { expected, setBy: 'owner', reason, updatedAt: new Date() },
          })
          .run();
      }
      const differences = open.filter((entry) => !seen.has(markOfDifference(entry)));
      const isWhole = actual.problem === null && actual.notChecked === null;
      const isStillUnknown = row.status === 'unknown' && actual.problem !== null;
      const status = isStillUnknown ? 'unknown' : differences.length > 0 ? 'changed' : isWhole ? 'ok' : 'unknown';
      transaction
        .update(checkResult)
        .set({
          status,
          severity: worstOf(differences, definition.severity),
          differences,
          actual: { ...actual, isReviewed: true },
          ...(status !== row.status && { firstSeenAt: new Date() }),
          ...(row.lastKnownStatus && {
            lastKnownStatus: differences.length > 0 ? ('changed' as const) : ('ok' as const),
            lastKnownSeverity: worstOf(differences, definition.severity),
          }),
        })
        .where(eq(checkResult.id, row.id))
        .run();
      if (isGone && differences.length === 0) transaction.delete(checkResult).where(eq(checkResult.id, row.id)).run();
      recordEvent(transaction, {
        machineId,
        type: 'check_accepted',
        message: `${message}. Reason: ${reason}`,
        actor,
      });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

const mostShown = 10;
const longestShown = 300;
const shortList = (values: string[]) =>
  [
    ...values.slice(0, mostShown).map((value) => value.slice(0, longestShown)),
    ...(values.length > mostShown ? [`and ${values.length - mostShown} more`] : []),
  ].join('; ') || 'nothing is there';

/** Only these are expected from now on. What nobody can see any more just ends, and is a new finding when it comes back. */
const isIn = (chosen: CheckDifference[]) => (item: ExpectedItem) =>
  chosen.some(({ id, actual }) => id === item.id && actual === item.value);

/** With the finding about the order the present one is accepted. Otherwise only the rules that came get a place among the others. */
function orderAccepted(items: ExpectedItem[], known: ExpectedItem[], actual: Actual, isOrderChosen: boolean) {
  const rules = items.filter(isRuleOfUfw);
  const [sequence, reference] = isOrderChosen ? [actual.items, known] : [known, actual.items];
  const first = sequence.flatMap((item) => rules.find(isSame(item)) ?? []);
  const rest = rules.filter((rule) => !first.includes(rule));
  return [...placeRules(first, rest, reference), ...items.filter((item) => !isRuleOfUfw(item) && !isOrder(item))];
}

/** For a machine that Fleet only monitors: from the next check on, its firewall is compared too. */
export function startFirewallChecks(database: Database, machineId: string, actor: string): ChangeResult {
  return database.transaction((transaction): ChangeResult => {
    const target = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
    if (!target) return { ok: false, problem: 'This machine no longer exists' };
    if (!isFirewallLeftOut(transaction, machineId)) return { ok: false, problem: notLeftOut };
    transaction
      .insert(expectedState)
      .values({
        machineId,
        checkKey: 'firewall_on',
        expected: { items: [] },
        setBy: 'owner',
        reason: 'Its firewall is checked too',
      })
      .onConflictDoNothing()
      .run();
    recordEvent(transaction, {
      machineId,
      type: 'check_changed',
      message: 'The firewall of this machine is now checked',
      actor,
    });
    return { ok: true };
  });
}
