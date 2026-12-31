import type { Transaction } from '../database/connection';
import { notification } from '../database/schema';

type NewNotification = Pick<
  typeof notification.$inferInsert,
  'dedupeKey' | 'kind' | 'severity' | 'machineId' | 'title' | 'body'
>;

/**
 * Puts a message for the owner in the outbox, in the transaction that saves the finding, so that neither exists without the other. Never a
 * secret in it. False when there is one with this key already, sent or not. To say an unchanged finding again on another day, put the day in the key.
 */
export function notify(transaction: Pick<Transaction, 'insert'>, values: NewNotification): boolean {
  const { changes } = transaction
    .insert(notification)
    .values({ ...values, nextAttemptAt: new Date() })
    .onConflictDoNothing({ target: notification.dedupeKey })
    .run();
  return changes > 0;
}
