import { and, count, desc, eq, isNull, lte } from 'drizzle-orm';
import {
  defaultSshPort,
  type ChangeResult,
  type CheckDifference,
  type CheckKey,
  type NotificationPanel,
  type OpenToldFinding,
} from '../../shared';
import { markOfDifference } from '../checks/accept';
import { openSinceOf } from '../checks/compare';
import { breakInSentences, isAboutOpenSsh } from '../checks/breakIn';
import { describeDifference } from '../checks/findingText';
import { sshListensOn } from '../checks/judges/ssh';
import { markOfId, portId } from '../checks/observation';
import { listOpenLines, type OpenLine } from '../checks/readChecks';
import type { Database, Reader } from '../database/connection';
import { machine, notification } from '../database/schema';
import { isUnread } from './startPanel';
import { formatMoment } from '../formatMoment';
import { getTimezone } from '../timezone';

export const entriesShown = 100;
const nameless = 'A machine without a name';
const gone = 'This notification no longer exists';
const stillOpen = "This is still open, so it cannot be dismissed. Fix it, or mark it as expected on the machine's page";

/** On every page. An index has the unread ones, so the age of the outbox does not matter. */
export const selectUnreadCount = (database: Reader) =>
  database.select({ unread: count() }).from(notification).where(isUnread);
export const countUnread = (database: Reader): number => selectUnreadCount(database).get()?.unread ?? 0;

type Message = typeof notification.$inferSelect;
type Told = Pick<Message, 'machineId' | 'findings' | 'kind' | 'body' | 'dedupeKey' | 'createdAt'>;

/** One finding of a message: by its key and ID, or by its line in a message from before those were saved. */
interface ToldThing {
  isAbout: (key: CheckKey, difference: CheckDifference) => boolean;
  isOpenSsh: boolean;
}

const countLine = /^and \d+ more$/m;
/** Messages of the checks from 0.3.0 and before have only their text. Of one that was cut, nobody knows the rest. */
const isOldCheckMessage = ({ findings, kind, dedupeKey, body }: Told) =>
  findings === null && kind === 'finding' && dedupeKey.startsWith('finding:') && !countLine.test(body);
const isCheckMessage = (message: Told) => message.findings !== null || isOldCheckMessage(message);
const listOldLines = ({ body }: Told) =>
  body.split('\n').filter((line) => line.includes(': ') && !breakInSentences.includes(line));

/** The value of a finding never changes its words, so it still ends the line. 0.3.0 had other words for what is gone. */
const isLineOf = (line: string, difference: CheckDifference) =>
  line.endsWith(`: ${describeDifference(difference)}`) ||
  (difference.actual === null && line.endsWith(`: not there any more: ${difference.expected ?? 'unknown'}`));
/** It had another value when the message was written, which nobody can find in its text now. */
const hasChangedSince = (difference: CheckDifference, saidAt: string) =>
  difference.firstSeenAt > saidAt && openSinceOf(difference) <= saidAt;
const portOfSsh = { id: portId('tcp', defaultSshPort), expected: null, actual: `${sshListensOn}${defaultSshPort}` };

function listTold(message: Told): ToldThing[] {
  if (!isOldCheckMessage(message)) {
    return (message.findings ?? []).map((told) => ({
      isAbout: (key, difference) =>
        told.key === key && told.idMark === markOfId(difference.id) && told.firstSeenAt >= openSinceOf(difference),
      isOpenSsh:
        told.key === 'ssh_public_ports' || (told.key === 'ssh_listening' && told.idMark === markOfId(portOfSsh.id)),
    }));
  }
  const saidAt = message.createdAt.toISOString();
  return listOldLines(message).map((line) => ({
    isAbout: (_, difference) => isLineOf(line, difference) && openSinceOf(difference) <= saidAt,
    isOpenSsh: line.endsWith(`: ${portOfSsh.actual}`) || /: Port \d+ over IPv[46]: Open to /.test(line),
  }));
}

interface PresentState {
  openFindings: OpenToldFinding[];
  /** Nothing of it is open. False also when nobody can tell. */
  isOver: boolean;
  /** The text of the message without what `openFindings` says better. */
  body: string;
}

/**
 * What of a message still holds. What was accepted, repaired or came back later is not open. What only changed is. Where public SSH was never
 * closed, a message about one part of it is about all of it.
 */
function readPresentState(database: Reader, messages: readonly Told[]): (message: Told) => PresentState {
  const machineIds = messages.flatMap((message) =>
    message.machineId && isCheckMessage(message) ? [message.machineId] : [],
  );
  const lines = machineIds.length > 0 ? listOpenLines(database, new Set(machineIds)) : [];
  return (message) => {
    const told = isCheckMessage(message) ? listTold(message) : [];
    const isToldBy = ({ key, history, differences }: OpenLine, { isAbout, isOpenSsh }: ToldThing) =>
      differences.some((difference) => isAbout(key, difference)) ||
      (isOpenSsh && history === 'never_closed' && differences.some(({ id }) => isAboutOpenSsh({ key, id })));
    const open = lines.filter(
      (line) => line.machineId === message.machineId && told.some((thing) => isToldBy(line, thing)),
    );
    const isAllOpen = open.length > 0 && told.every((thing) => open.some((line) => isToldBy(line, thing)));
    const isNeverClosed = open.every(
      ({ key, history, differences }) =>
        history === 'never_closed' && differences.every(({ id }) => isAboutOpenSsh({ key, id })),
    );
    const isSaidBelow = (text: string) =>
      open.some((line) => line.text === text || line.differences.some((difference) => isLineOf(text, difference))) ||
      // It was true when it was sent, but what is open was never closed.
      (isAllOpen && isNeverClosed && (breakInSentences.includes(text) || text.endsWith(`: ${portOfSsh.actual}`)));
    const mayHaveChanged =
      isOldCheckMessage(message) &&
      lines.some(
        ({ machineId, differences }) =>
          machineId === message.machineId &&
          differences.some((difference) => hasChangedSince(difference, message.createdAt.toISOString())),
      );
    return {
      isOver: isCheckMessage(message) && open.length === 0 && !mayHaveChanged,
      openFindings: open.flatMap(({ machineId, machineName, key, title, text, differences }) => {
        const [first] = differences;
        return first
          ? [
              {
                check: { machineId, machineName, key, title },
                text,
                mark: markOfDifference(first),
                canFix: first.canFix,
              },
            ]
          : [];
      }),
      body: message.body
        .split('\n')
        .filter((text) => !isSaidBelow(text))
        .join('\n'),
    };
  };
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
  const readPresent = readPresentState(
    database,
    shown.map(({ message }) => message),
  );
  return {
    entries: shown.map(({ message, name, label }) => ({
      id: message.id,
      kind: message.kind,
      severity: message.severity,
      title: message.title,
      ...readPresent(message),
      at: formatMoment(message.createdAt),
      isRead: message.readAt !== null,
      machine: message.machineId === null ? null : { id: message.machineId, name: name ?? label ?? nameless },
      isAboutChecks: isCheckMessage(message),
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
      if (readPresentState(transaction, [message])(message).openFindings.length > 0)
        return { ok: false, problem: stillOpen };
      transaction.update(notification).set({ dismissedAt: now }).where(eq(notification.id, id)).run();
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
