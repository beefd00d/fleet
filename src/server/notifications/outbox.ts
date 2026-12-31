import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  notificationFormatLabels,
  notificationFormatSchema,
  type CheckSeverity,
  type MessageState,
  type NotificationFormat,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { machine, notification } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import type { SendOutcome } from './sendMessage';

/** After this Fleet gives up. A finding that is still open is in the next daily summary. */
export const longestWaitMilliseconds = 24 * 3_600_000;
const messagesShown = 20;

type Notification = typeof notification.$inferSelect;

/** The others wait for the daily summary. */
export const isSentAlone = ({ severity }: { severity?: CheckSeverity | null | undefined }) =>
  !severity || severity === 'critical';

// Which target already has a message that another one still waits for. A mark that is saved before each attempt survives a stop of the
// worker in the middle, which would otherwise send the message twice.
const deliveriesKey = 'notification_deliveries';
const deliverySchema = z.enum(['sending', 'sent', 'unknown']);
type Delivery = z.infer<typeof deliverySchema>;
const deliveriesSchema = z.record(z.string(), z.partialRecord(notificationFormatSchema, deliverySchema));
type Deliveries = z.infer<typeof deliveriesSchema>;

const readDeliveries = (database: Reader): Deliveries =>
  readSavedSetting(database, deliveriesKey, deliveriesSchema) ?? {};

const listWaiting = (database: Reader, now: Date): Notification[] =>
  database
    .select()
    .from(notification)
    .where(
      and(isNull(notification.sentAt), gt(notification.createdAt, new Date(now.getTime() - longestWaitMilliseconds))),
    )
    .all()
    .filter(isSentAlone);

/** The fewest attempts first, so that a message which a target always refuses does not stand in the way of the others. */
const compareTurns = (first: Notification, second: Notification) =>
  first.attempts - second.attempts || first.createdAt.getTime() - second.createdAt.getTime();

function changeDeliveries(transaction: Transaction, now: Date, change: (deliveries: Deliveries) => void) {
  const deliveries = readDeliveries(transaction);
  change(deliveries);
  const waitingIds = new Set(listWaiting(transaction, now).map(({ id }) => id));
  writeSavedSetting(
    transaction,
    deliveriesKey,
    Object.fromEntries(Object.entries(deliveries).filter(([id]) => waitingIds.has(id))),
  );
}

const inTransaction = <Result>(database: Database, work: (transaction: Transaction) => Result) =>
  database.transaction(work, { behavior: 'immediate' });

const describeUnknown = (format: NotificationFormat, problem: string) =>
  `${notificationFormatLabels[format]}: ${problem}`;

/** Takes a message out of the outbox when no target is left that still has to get it. */
function finishMessage(transaction: Transaction, id: string, deliveries: Deliveries, formats: NotificationFormat[]) {
  const states = formats.map((format) => deliveries[id]?.[format]);
  if (states.some((state) => state !== 'sent' && state !== 'unknown')) return;
  transaction
    .update(notification)
    .set({ sentAt: new Date(), ...(!states.includes('unknown') && { lastError: null }) })
    .where(eq(notification.id, id))
    .run();
}

/**
 * For the start of a run, when nothing can be on its way. What was on its way when the worker was killed can have arrived, so it is not
 * sent again. A message also ends here when the only target that it waited for was removed.
 */
export function settleInterrupted(database: Database, formats: NotificationFormat[]) {
  if (Object.keys(readDeliveries(database)).length === 0) return;
  inTransaction(database, (transaction) =>
    changeDeliveries(transaction, new Date(), (deliveries) => {
      for (const [id, states] of Object.entries(deliveries)) {
        for (const format of formats.filter((one) => states[one] === 'sending')) {
          states[format] = 'unknown';
          const lastError = describeUnknown(
            format,
            'Fleet was stopped while it sent the message, and does not know whether it arrived',
          );
          transaction.update(notification).set({ lastError }).where(eq(notification.id, id)).run();
        }
        finishMessage(transaction, id, deliveries, formats);
      }
    }),
  );
}

/** Marks the next message for this target as being sent. Undefined when there is none. */
export function takeMessage(database: Database, format: NotificationFormat, now = new Date()) {
  return inTransaction(database, (transaction) => {
    const deliveries = readDeliveries(transaction);
    const [next] = listWaiting(transaction, now)
      .filter(({ id }) => !deliveries[id]?.[format])
      .sort(compareTurns);
    if (!next) return undefined;
    markDelivery(transaction, { id: next.id, format, now }, 'sending');
    const { machineId } = next;
    const machineName =
      (machineId &&
        transaction.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()?.name) ||
      null;
    return { ...next, machineName };
  });
}

function markDelivery(
  transaction: Transaction,
  { id, format, now }: { id: string; format: NotificationFormat; now: Date },
  delivery: Delivery,
) {
  changeDeliveries(transaction, now, (deliveries) => {
    deliveries[id] = { ...deliveries[id], [format]: delivery };
  });
}

interface Attempt {
  id: string;
  format: NotificationFormat;
  /** All targets that there are. */
  formats: NotificationFormat[];
  outcome: SendOutcome;
  /** When the target is asked again after a failure. */
  retryAt: Date | null;
}

/** Saves how an attempt went. */
export function settleMessage(transaction: Transaction, { id, format, formats, outcome, retryAt }: Attempt) {
  if (outcome.status !== 'delivered') {
    const row = transaction.select().from(notification).where(eq(notification.id, id)).get();
    transaction
      .update(notification)
      .set({
        attempts: (row?.attempts ?? 0) + 1,
        lastError: describeUnknown(format, outcome.problem),
        ...(retryAt && { nextAttemptAt: retryAt }),
      })
      .where(eq(notification.id, id))
      .run();
  }
  changeDeliveries(transaction, new Date(), (deliveries) => {
    const { [format]: _attempt, ...others } = deliveries[id] ?? {};
    deliveries[id] =
      outcome.status === 'failed'
        ? others
        : { ...others, [format]: outcome.status === 'delivered' ? 'sent' : 'unknown' };
    finishMessage(transaction, id, deliveries, formats);
  });
}

function describeState(row: Notification, now: Date): MessageState {
  if (!isSentAlone(row)) return row.sentAt ? 'in_summary' : 'for_summary';
  if (row.sentAt) return row.lastError ? 'unknown' : 'sent';
  return now.getTime() - row.createdAt.getTime() > longestWaitMilliseconds ? 'given_up' : 'waiting';
}

/** The latest messages for the page, newest first. */
export const listMessages = (database: Reader, now = new Date()) =>
  database
    .select()
    .from(notification)
    .orderBy(desc(notification.createdAt))
    .limit(messagesShown)
    .all()
    .map((row) => ({
      id: row.id,
      title: row.title,
      severity: row.severity,
      machineId: row.machineId,
      at: formatMoment(row.createdAt),
      state: describeState(row, now),
      problem: row.lastError,
    }));

export type ShownMessage = ReturnType<typeof listMessages>[number];
