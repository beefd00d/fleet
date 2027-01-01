import { asc, count, eq, isNull, or } from 'drizzle-orm';
import type { ChangeResult, HideError } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { logIgnoreRule } from '../database/schema';
import { recordEvent } from '../events/events';
import { requestTask } from '../schedules/schedules';
import type { IgnoreRule } from './errorQuery';
import { readLogErrors } from './logSnapshots';

/** Of all machines together. Each makes the question to the log server longer. */
const mostRules = 200;

/** Those that count for this machine: its own, and those for every machine. */
export const listIgnoreRules = (database: Reader, machineId: string) =>
  database
    .select()
    .from(logIgnoreRule)
    .where(or(isNull(logIgnoreRule.machineId), eq(logIgnoreRule.machineId, machineId)))
    .orderBy(asc(logIgnoreRule.createdAt), asc(logIgnoreRule.id))
    .all();

/** For rules that `listIgnoreRules` gave for the machine of the group. */
export const isHidden = (group: { service: string; pattern: string }, rules: readonly IgnoreRule[]) =>
  rules.some(({ service, pattern }) => pattern === group.pattern && (service === null || service === group.service));

/** The counts are wrong until they are made again. */
const countAgain = (transaction: Transaction, actor: string) =>
  requestTask(transaction, { taskKey: 'log_counts', machineId: null, actor });

/** The text is in no event, because a line can hold a password and events are never removed. */
export function hideError(
  database: Database,
  { machineId, service, pattern, scope }: HideError,
  actor: string,
): ChangeResult {
  return database.transaction(
    (transaction): ChangeResult => {
      const isShown = readLogErrors(transaction, machineId)?.groups.some(
        (group) => group.service === service && group.pattern === pattern,
      );
      if (!isShown) return { ok: false, problem: 'This message is no longer on the page. Read the errors again' };
      const rules = listIgnoreRules(transaction, machineId);
      const wanted = {
        machineId: scope === 'everywhere' ? null : machineId,
        service: scope === 'service' ? service : null,
        pattern,
      };
      const isThere = rules.some(
        (rule) => rule.pattern === pattern && rule.service === wanted.service && rule.machineId === wanted.machineId,
      );
      if (isThere) return { ok: true };
      const all = transaction.select({ total: count() }).from(logIgnoreRule).get()?.total ?? 0;
      if (all >= mostRules) {
        return { ok: false, problem: `There are ${mostRules} hidden messages already. Show one again first` };
      }
      transaction.insert(logIgnoreRule).values(wanted).run();
      const where = { service: 'for one service', machine: 'for this machine', everywhere: 'on every machine' };
      recordEvent(transaction, {
        machineId,
        type: 'log_rules_changed',
        message: `Hid an error in the logs ${where[scope]}`,
        actor,
      });
      countAgain(transaction, actor);
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

export function showError(database: Database, { ruleId }: { ruleId: string }, actor: string): ChangeResult {
  return database.transaction(
    (transaction): ChangeResult => {
      const rule = transaction.delete(logIgnoreRule).where(eq(logIgnoreRule.id, ruleId)).returning().get();
      if (!rule) return { ok: false, problem: 'This message is not hidden any more' };
      recordEvent(transaction, {
        machineId: rule.machineId,
        type: 'log_rules_changed',
        message: `Shows a hidden error in the logs again${rule.machineId ? '' : ', on every machine'}`,
        actor,
      });
      countAgain(transaction, actor);
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}
