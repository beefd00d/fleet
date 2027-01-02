import type { Transaction } from '../database/connection';
import { notification } from '../database/schema';
import { readSchedule, requestTask } from '../schedules/schedules';
import { isSentAlone } from './outbox';

type NewNotification = Pick<
  typeof notification.$inferInsert,
  'dedupeKey' | 'kind' | 'severity' | 'machineId' | 'title' | 'body' | 'findings'
>;

/**
 * Puts a message for the owner in the outbox, in the transaction that saves the finding, so that neither exists without the other. Never a
 * secret in it. False when there is one with this key already, sent or not. A critical one is sent at once. A warning or a notice waits for the
 * daily summary. That also has all open differences from `check_result`, so a check calls this only for what is critical and new.
 */
export function notify(transaction: Pick<Transaction, 'insert' | 'select'>, values: NewNotification): boolean {
  const { changes } = transaction
    .insert(notification)
    .values({ ...values, nextAttemptAt: new Date() })
    .onConflictDoNothing({ target: notification.dedupeKey })
    .run();
  const isNew = changes > 0;
  // A run that is asked for ignores the schedule, which the owner can have switched off.
  if (isNew && isSentAlone(values) && readSchedule(transaction, 'notifications_send').enabled) {
    requestTask(transaction, { taskKey: 'notifications_send', machineId: null, actor: 'fleet' });
  }
  return isNew;
}
