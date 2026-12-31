import { and, eq } from 'drizzle-orm';
import type { UfwRule } from '../../shared';
import { readExpected } from '../checks/compare';
import { itemOfRule } from '../checks/judges/firewall';
import type { Transaction } from '../database/connection';
import { expectedState } from '../database/schema';

/**
 * A rule that the owner took away in Fleet is not expected any more. The check adopts what Fleet adds, but it cannot tell who
 * took away a rule that somebody else had made.
 */
export function forgetRules(transaction: Transaction, machineId: string, removed: readonly UfwRule[]) {
  const row = transaction
    .select()
    .from(expectedState)
    .where(and(eq(expectedState.machineId, machineId), eq(expectedState.checkKey, 'firewall_rules')))
    .get();
  const items = readExpected(row);
  if (!row || !items) return;
  const gone = new Set(removed.map((rule) => itemOfRule(rule).id));
  const left = items.filter(({ id }) => !gone.has(id)).map((item) => ({ ...item }));
  if (left.length === items.length) return;
  transaction
    .update(expectedState)
    .set({ expected: { items: left } })
    .where(eq(expectedState.id, row.id))
    .run();
}
