import { and, count, desc, eq, isNull, lte } from 'drizzle-orm';
import type { ChangeResult, NotificationPanel, OpenToldFinding } from '../../shared';
import { markOfDifference } from '../checks/accept';
import { openSinceOf } from '../checks/compare';
import { describeDifference } from '../checks/endChecks';
import { markOfId } from '../checks/observation';
import { listOpenDifferences } from '../checks/readChecks';
import type { Database, Reader } from '../database/connection';
import { machine, notification } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { getTimezone } from '../timezone';

export const entriesShown = 100;
const nameless = 'A machine without a name';
const gone = 'This notification does not exist any more';
const stillOpen =
  'This is still open, so it cannot be dismissed. Fix it, or say on the page of the machine that it is expected';

const isUnread = and(isNull(notification.readAt), isNull(notification.dismissedAt));

/** On every page. An index has the unread ones, so the age of the outbox does not matter. */
export const selectUnreadCount = (database: Reader) =>
  database.select({ unread: count() }).from(notification).where(isUnread);
export const countUnread = (database: Reader): number => selectUnreadCount(database).get()?.unread ?? 0;

type Told = Pick<typeof notification.$inferSelect, 'machineId' | 'findings'>;

/** Gives what is still open now of the findings that a message told about. What was accepted, repaired or came back later is not. What only changed is. */
function readOpenFindings(database: Reader, messages: readonly Told[]) {
  const machineIds = messages.flatMap(({ machineId, findings }) => (machineId && findings?.length ? [machineId] : []));
  const open = machineIds.length > 0 ? listOpenDifferences(database, new Set(machineIds)) : [];
  return ({ machineId: toldMachineId, findings }: Told): OpenToldFinding[] =>
    open
      .filter(
        ({ machineId, key, difference }) =>
          machineId === toldMachineId &&
          findings?.some(
            (told) =>
              told.key === key &&
              told.idMark === markOfId(difference.id) &&
              told.firstSeenAt >= openSinceOf(difference),
          ),
      )
      .map(({ machineId, machineName, key, title, canFix, difference }) => ({
        check: { machineId, machineName, key, title },
        text: describeDifference(difference),
        mark: markOfDifference(difference),
        canFix,
      }));
}

/** The newest messages that were not dismissed. Whether they were sent, or an address is set up at all, does not matter. */
export function readPanel(database: Reader): NotificationPanel {
  const rows = database
    .select({ message: notification, name: machine.name, label: machine.providerLabel })
    .from(notification)
    .leftJoin(machine, eq(notification.machineId, machine.id))
    .where(isNull(notification.dismissedAt))
    .orderBy(desc(notification.createdAt), desc(notification.id))
    .limit(entriesShown + 1)
    .all();
  const shown = rows.slice(0, entriesShown);
  const findOpen = readOpenFindings(
    database,
    shown.map(({ message }) => message),
  );
  return {
    entries: shown.map(({ message, name, label }) => ({
      id: message.id,
      kind: message.kind,
      severity: message.severity,
      title: message.title,
      body: message.body,
      at: formatMoment(message.createdAt),
      isRead: message.readAt !== null,
      machine: message.machineId === null ? null : { id: message.machineId, name: name ?? label ?? nameless },
      isAboutChecks: message.findings !== null,
      openFindings: findOpen(message),
    })),
    hasMore: rows.length > entriesShown,
    timeZone: getTimezone(),
  };
}

export function markRead(database: Database, id: string, now = new Date()): ChangeResult {
  database
    .update(notification)
    .set({ readAt: now })
    .where(and(eq(notification.id, id), isUnread))
    .run();
  return { ok: true };
}

/** Everything up to the newest one that the owner saw, also what is too old for the panel. */
export function markAllRead(database: Database, newestId: string, now = new Date()): ChangeResult {
  const newest = database.select().from(notification).where(eq(notification.id, newestId)).get();
  if (!newest) return { ok: false, problem: gone };
  database
    .update(notification)
    .set({ readAt: now })
    .where(and(isUnread, lte(notification.createdAt, newest.createdAt)))
    .run();
  return { ok: true };
}

/** Takes it out of the panel for good. The row stays, because the sender and the daily summary work from it. */
export const dismiss = (database: Database, id: string, now = new Date()): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const message = transaction.select().from(notification).where(eq(notification.id, id)).get();
      if (!message) return { ok: false, problem: gone };
      if (readOpenFindings(transaction, [message])(message).length > 0) return { ok: false, problem: stillOpen };
      transaction.update(notification).set({ dismissedAt: now }).where(eq(notification.id, id)).run();
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
