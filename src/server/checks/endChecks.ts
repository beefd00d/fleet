import { and, eq, inArray } from 'drizzle-orm';
import { isCheckKey, type CheckKey } from '../../shared';
import type { Transaction } from '../database/connection';
import { checkResult } from '../database/schema';
import { recordEvent } from '../events/events';
import { readPublicSshHistory } from '../ssh/publicSshHistory';
import { describeEvent, type CheckEvent } from './findingText';

/**
 * For checks that do not apply any more, by what the owner or Fleet decided. Nobody knows then that something was repaired, so an event says
 * which findings were open.
 */
export function endChecks(
  transaction: Transaction,
  machineId: string,
  keys: readonly CheckKey[],
  event: Exclude<CheckEvent, 'Not as expected'> = 'No longer checked',
) {
  const ended = transaction
    .delete(checkResult)
    .where(and(eq(checkResult.machineId, machineId), inArray(checkResult.checkKey, [...keys])))
    .returning()
    .all();
  const history = readPublicSshHistory(transaction, machineId);
  for (const { checkKey, differences } of ended) {
    if (!isCheckKey(checkKey) || !differences?.length) continue;
    recordEvent(transaction, {
      machineId,
      type: 'check_changed',
      message: describeEvent(event, checkKey, differences, history),
      actor: 'fleet',
    });
  }
}
