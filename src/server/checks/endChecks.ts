import { and, eq, inArray } from 'drizzle-orm';
import { checkDefinitions, isCheckKey, type CheckDifference, type CheckKey } from '../../shared';
import type { Transaction } from '../database/connection';
import { checkResult } from '../database/schema';
import { recordEvent } from '../events/events';

const mostLines = 10;
const longestLine = 300;

/** One line of a list, short enough for a message. */
const shorten = (text: string) => (text.length > longestLine ? `${text.slice(0, longestLine)}…` : text);
export const describeDifference = ({ expected, actual }: CheckDifference) =>
  shorten(actual ?? `not there any more: ${expected ?? 'unknown'}`);
export const joinLines = (lines: string[], separator: string) =>
  [...lines.slice(0, mostLines), ...(lines.length > mostLines ? [`and ${lines.length - mostLines} more`] : [])].join(
    separator,
  );

/**
 * For checks that do not apply any more, by what the owner or Fleet decided. Nobody knows then that something was repaired, so an event says
 * which findings were open.
 */
export function endChecks(
  transaction: Transaction,
  machineId: string,
  keys: readonly CheckKey[],
  event: 'Not checked any more' | 'As expected again' = 'Not checked any more',
) {
  const ended = transaction
    .delete(checkResult)
    .where(and(eq(checkResult.machineId, machineId), inArray(checkResult.checkKey, [...keys])))
    .returning()
    .all();
  for (const { checkKey, differences } of ended) {
    if (!isCheckKey(checkKey) || !differences?.length) continue;
    recordEvent(transaction, {
      machineId,
      type: 'check_changed',
      message: `${event}, ${checkDefinitions[checkKey].title}: ${joinLines(differences.map(describeDifference), '; ')}`,
      actor: 'fleet',
    });
  }
}
