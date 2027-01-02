import { and, desc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import {
  notificationFormatLabels,
  type CheckSeverity,
  type Deliveries,
  type Delivery,
  type MessageState,
  type NotificationFormat,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { machine, notification } from '../database/schema';
import { formatMoment } from '../formatMoment';
import type { SendOutcome } from './sendMessage';

/** After this Fleet gives up. A finding that is still open is in the next daily summary. */
export const longestWaitMilliseconds = 24 * 3_600_000;
/** Short enough that a new critical finding does not wait for long once the target is back. */
export const longestPauseMilliseconds = 15 * 60_000;
const messagesShown = 20;

type Notification = typeof notification.$inferSelect;

/** The others wait for the daily summary. */
export const isSentAlone = ({ severity }: { severity?: CheckSeverity | null | undefined }) =>
  !severity || severity === 'critical';

const listWaiting = (database: Reader, now: Date): Notification[] =>
  database
    .select()
    .from(notification)
    .where(
      and(isNull(notification.sentAt), gt(notification.createdAt, new Date(now.getTime() - longestWaitMilliseconds))),
    )
    .all()
    .filter(isSentAlone);

/**
 * The oldest first, because "works again" means nothing before "is down". A message that the target refused goes after all others, so that it
 * does not stand in their way.
 */
const compareTurns = (format: NotificationFormat) => (first: Notification, second: Notification) =>
  Number(first.deliveries?.[format] === 'refused') - Number(second.deliveries?.[format] === 'refused') ||
  first.createdAt.getTime() - second.createdAt.getTime();

/** Only a refused message has a pause of its own. A longer one than any can be comes from a clock that was set back. */
function isResting({ nextAttemptAt }: Notification, now: Date) {
  const left = nextAttemptAt.getTime() - now.getTime();
  return left > 0 && left <= longestPauseMilliseconds;
}

const inTransaction = <Result>(database: Database, work: (transaction: Transaction) => Result) =>
  database.transaction(work, { behavior: 'immediate' });

const describeUnknown = (format: NotificationFormat, problem: string) =>
  `${notificationFormatLabels[format]}: ${problem}`;

const isExpired = ({ createdAt }: Notification, now: Date) =>
  now.getTime() - createdAt.getTime() > longestWaitMilliseconds;

/**
 * Saves which targets have a message, and takes it out of the outbox when no target is left that still has to get it. The mark that is
 * saved before each attempt survives a stop of the worker in the middle, which would otherwise send the message twice.
 */
function saveDeliveries(transaction: Transaction, id: string, deliveries: Deliveries, formats: NotificationFormat[]) {
  const states = formats.map((format) => deliveries[format]);
  const isFinished = states.every((state) => state === 'sent' || state === 'unknown');
  transaction
    .update(notification)
    .set(
      isFinished
        ? { deliveries: null, sentAt: new Date(), ...(!states.includes('unknown') && { lastError: null }) }
        : { deliveries },
    )
    .where(eq(notification.id, id))
    .run();
}

const listStarted = (database: Reader): Notification[] =>
  database
    .select()
    .from(notification)
    .where(and(isNull(notification.sentAt), isNotNull(notification.deliveries)))
    .all();

/**
 * For the start of a run, when nothing can be on its way. What was on its way when the worker was killed can have arrived, so it is not
 * sent again. A message also ends here when the only target that it waited for was removed.
 */
export function settleInterrupted(database: Database, formats: NotificationFormat[], now = new Date()) {
  if (listStarted(database).length === 0) return;
  inTransaction(database, (transaction) => {
    for (const row of listStarted(transaction)) {
      const deliveries = { ...row.deliveries };
      for (const format of formats.filter((one) => deliveries[one] === 'sending')) {
        deliveries[format] = 'unknown';
        const lastError = describeUnknown(
          format,
          'Fleet was stopped while it was sending the message, and does not know whether it arrived',
        );
        transaction.update(notification).set({ lastError }).where(eq(notification.id, row.id)).run();
      }
      saveDeliveries(transaction, row.id, deliveries, formats);
      if (isExpired(row, now)) {
        transaction.update(notification).set({ deliveries: null }).where(eq(notification.id, row.id)).run();
      }
    }
  });
}

/** How often in a row the target failed on it. */
export const countFailures = ({ deliveries }: Pick<Notification, 'deliveries'>, format: NotificationFormat) => {
  const delivery = deliveries?.[format];
  return typeof delivery === 'object' ? delivery.failures : 0;
};

/** Still to be sent, and never refused. */
const isInTurn = ({ deliveries }: Notification, format: NotificationFormat) =>
  !deliveries?.[format] || typeof deliveries[format] === 'object';

/** Marks the next message for this target as being sent. Undefined when there is none. */
export const takeMessage = (database: Database, format: NotificationFormat, now = new Date()) =>
  take(database, format, (transaction) => {
    const [next] = listWaiting(transaction, now)
      .filter((row) => isInTurn(row, format) || (row.deliveries?.[format] === 'refused' && !isResting(row, now)))
      .sort(compareTurns(format));
    return next;
  });

/**
 * Another one than the messages on which the target failed, to find out which side is at fault. The one that was tried least, so that bad ones
 * do not hide a good one.
 */
export const takeOtherMessage = (
  database: Database,
  format: NotificationFormat,
  ids: readonly string[],
  now = new Date(),
) =>
  take(database, format, (transaction) => {
    const [next] = listWaiting(transaction, now)
      .filter((row) => !ids.includes(row.id) && isInTurn(row, format))
      .sort(
        (first, second) =>
          countFailures(first, format) - countFailures(second, format) || compareTurns(format)(first, second),
      );
    return next;
  });

/** One that is refused, without its pause. */
export const takeRefusedMessage = (database: Database, format: NotificationFormat, id: string, now = new Date()) =>
  take(database, format, (transaction) =>
    listWaiting(transaction, now).find((row) => row.id === id && row.deliveries?.[format] === 'refused'),
  );

function take(
  database: Database,
  format: NotificationFormat,
  choose: (transaction: Transaction) => Notification | undefined,
) {
  return inTransaction(database, (transaction) => {
    const next = choose(transaction);
    if (!next) return undefined;
    transaction
      .update(notification)
      .set({ deliveries: { ...next.deliveries, [format]: 'sending' } })
      .where(eq(notification.id, next.id))
      .run();
    const { machineId } = next;
    const machineName =
      (machineId &&
        transaction.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()?.name) ||
      null;
    return { ...next, machineName };
  });
}

export type TakenMessage = NonNullable<ReturnType<typeof takeMessage>>;

/** The target took another one meanwhile, so this message is at fault. It goes behind the others, and is still tried. */
export const markRefused = (database: Database, id: string, format: NotificationFormat) =>
  inTransaction(database, (transaction) => {
    const row = transaction.select().from(notification).where(eq(notification.id, id)).get();
    if (!row || row.sentAt || !isInTurn(row, format)) return;
    transaction
      .update(notification)
      .set({ deliveries: { ...row.deliveries, [format]: 'refused' } })
      .where(eq(notification.id, id))
      .run();
  });

interface Attempt {
  /** As it was taken. */
  message: TakenMessage;
  format: NotificationFormat;
  /** All targets that there are. */
  formats: NotificationFormat[];
  outcome: SendOutcome;
  /** When the target is asked again after a failure. */
  retryAt: Date | null;
}

function readDelivery({ message, format, outcome }: Attempt): Delivery {
  if (outcome.status !== 'failed') return outcome.status === 'delivered' ? 'sent' : 'unknown';
  if (outcome.blame === 'message' || message.deliveries?.[format] === 'refused') return 'refused';
  return { failures: countFailures(message, format) + (outcome.blame === 'unclear' ? 1 : 0) };
}

/** Saves how an attempt went. */
export function settleMessage(transaction: Transaction, attempt: Attempt) {
  const { message, format, formats, outcome, retryAt } = attempt;
  const { id } = message;
  const row = transaction.select().from(notification).where(eq(notification.id, id)).get();
  if (!row) return;
  if (outcome.status !== 'delivered') {
    transaction
      .update(notification)
      .set({
        attempts: row.attempts + 1,
        lastError: describeUnknown(format, outcome.problem),
        ...(retryAt && { nextAttemptAt: retryAt }),
      })
      .where(eq(notification.id, id))
      .run();
  }
  saveDeliveries(transaction, id, { ...row.deliveries, [format]: readDelivery(attempt) }, formats);
}

function describeState(row: Notification, now: Date): MessageState {
  if (!isSentAlone(row)) return row.sentAt ? 'in_summary' : 'for_summary';
  if (row.sentAt) return row.lastError ? 'unknown' : 'sent';
  return isExpired(row, now) ? 'given_up' : 'waiting';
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
