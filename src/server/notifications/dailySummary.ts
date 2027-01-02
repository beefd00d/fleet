import { and, eq, inArray, isNull, lte } from 'drizzle-orm';
import { checkAreas, checkDefinitions, checkSeverities, isCheckKey, type CheckSeverity } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { checkResult, notification } from '../database/schema';
import { worstOf } from '../checks/compare';
import { describeFindings } from '../checks/findingText';
import { listJudgedMachines } from '../checks/judgedMachines';
import { formatMoment } from '../formatMoment';
import { readPublicSshHistory } from '../ssh/publicSshHistory';
import { cleanText, cutText } from './messageText';
import { notify } from './notify';
import { isSentAlone, longestWaitMilliseconds } from './outbox';

const dayMilliseconds = 24 * 3_600_000;
const longestLineBytes = 250;
/** So that the whole text fits into every format, also after escaping. */
const longestLinesBytes = 1800;

interface Line {
  severity: CheckSeverity;
  text: string;
  /** The message in the outbox that the line comes from. */
  messageId?: string;
}

const summaryKeyOf = (writtenAt: Date) => `daily_summary ${writtenAt.toISOString()}`;

/** Puts one message with everything that is open into the outbox. False when there is nothing to say. */
export function writeDailySummary(transaction: Transaction, now = new Date()): boolean {
  takeBackUnsent(transaction, now);
  const waiting = transaction
    .select()
    .from(notification)
    .where(isNull(notification.sentAt))
    .orderBy(notification.createdAt)
    .all()
    .filter((row) => !isSentAlone(row));
  const { lines: findings, repeatedIds } = listOpenFindings(transaction, now);
  const lines = [
    ...findings,
    ...listUnansweredMachines(transaction, now),
    ...listUnconfirmed(transaction, now).filter(({ messageId }) => !repeatedIds.has(messageId)),
    ...waiting.map(({ id, severity, title }): Line => ({ severity: severity ?? 'notice', text: title, messageId: id })),
  ];
  if (lines.length === 0) return false;
  const { body, shown } = joinLines(lines);
  // Those without room wait for the next summary.
  const shownIds = new Set(shown.map(({ messageId }) => messageId));
  const sentIds = waiting.map(({ id }) => id).filter((id) => shownIds.has(id));
  transaction.update(notification).set({ sentAt: now }).where(inArray(notification.id, sentIds)).run();
  return notify(transaction, {
    // The time and not the day, because the owner can ask for another one.
    dedupeKey: summaryKeyOf(now),
    kind: 'daily_summary',
    severity: null,
    machineId: null,
    title: `Fleet, daily summary: ${countSeverities(lines)}`,
    body,
  });
}

/** What was in a summary that never arrived waits for the next one again. Its `sentAt` is the moment in the key of that summary. */
function takeBackUnsent(transaction: Transaction, now: Date) {
  const waiting = transaction
    .select({ sentAt: notification.sentAt, dedupeKey: notification.dedupeKey })
    .from(notification)
    .where(inArray(notification.severity, ['warning', 'notice']))
    .all();
  const unsentKeys = new Set(
    transaction
      .select({ dedupeKey: notification.dedupeKey })
      .from(notification)
      .where(
        and(
          eq(notification.kind, 'daily_summary'),
          isNull(notification.sentAt),
          lte(notification.createdAt, new Date(now.getTime() - longestWaitMilliseconds)),
        ),
      )
      .all()
      .map(({ dedupeKey }) => dedupeKey),
  );
  const lostKeys = waiting
    .filter(({ sentAt }) => sentAt && unsentKeys.has(summaryKeyOf(sentAt)))
    .map(({ dedupeKey }) => dedupeKey);
  transaction.update(notification).set({ sentAt: null }).where(inArray(notification.dedupeKey, lostKeys)).run();
}

/**
 * All that is open, without a critical one that the owner was told in the last day. `repeatedIds` are the messages that a line stands for, so
 * that they need none of their own.
 */
function listOpenFindings(
  database: Reader,
  now: Date,
): { lines: Line[]; repeatedIds: ReadonlySet<string | undefined> } {
  const messages = listCriticalMessages(database);
  const repeatedIds = new Set<string>();
  const isYoung = (moment: Date) => now.getTime() - moment.getTime() < dayMilliseconds;
  const isNews = (machineId: string, severity: CheckSeverity, firstSeenAt: Date): boolean => {
    if (severity !== 'critical') return false;
    // The check writes the message right after it saw the finding.
    const message = messages.find((one) => one.machineId === machineId && one.createdAt >= firstSeenAt);
    if (!message) return isYoung(firstSeenAt);
    if (isUnconfirmed(message, now)) {
      repeatedIds.add(message.id);
      return false;
    }
    return !message.sentAt || isYoung(message.sentAt);
  };
  const lines = listResults(database).flatMap(({ machineName, result }) => {
    const { machineId, checkKey, status, severity, lastKnownStatus, differences, firstSeenAt } = result;
    // A machine that does not answer hides no open finding.
    const isOpen = status === 'changed' || (status === 'unknown' && lastKnownStatus === 'changed');
    if (!isOpen || !isCheckKey(checkKey)) return [];
    const { problemTitle, area } = checkDefinitions[checkKey];
    const place = `${machineName}, ${checkAreas[area]}`;
    if (!differences?.length) {
      const known = (status === 'unknown' ? result.lastKnownSeverity : null) ?? severity;
      return isNews(machineId, known, firstSeenAt) ? [] : [{ severity: known, text: `${place}: ${problemTitle}` }];
    }
    const old = differences.filter(
      (difference) => !isNews(machineId, difference.severity, new Date(difference.firstSeenAt)),
    );
    return describeFindings(checkKey, old, readPublicSshHistory(database, machineId)).map((line) => ({
      severity: worstOf(line.differences, severity),
      text: `${place}: ${line.text}. ${[...new Set(line.differences.map(({ meaning }) => meaning))].join(' ')}`,
    }));
  });
  return { lines, repeatedIds };
}

const listCriticalMessages = (database: Reader) =>
  database
    .select()
    .from(notification)
    .where(and(eq(notification.severity, 'critical'), eq(notification.kind, 'finding')))
    .orderBy(notification.createdAt)
    .all();

/** Fleet gave it up, or does not know whether it arrived. */
const isUnconfirmed = ({ sentAt, createdAt, lastError }: typeof notification.$inferSelect, now: Date): boolean =>
  sentAt ? lastError !== null : now.getTime() - createdAt.getTime() >= longestWaitMilliseconds;

function listResults(database: Reader) {
  const names = new Map(listJudgedMachines(database).map(({ id, name }) => [id, name ?? 'a machine']));
  return database
    .select()
    .from(checkResult)
    .all()
    .flatMap((result) => {
      const machineName = names.get(result.machineId);
      return machineName === undefined ? [] : [{ machineName, result }];
    });
}

/** One line for each machine, because one that is away fails all of its checks. */
function listUnansweredMachines(database: Reader, now: Date): Line[] {
  const unread = new Map<string, Date[]>();
  for (const { machineName, result } of listResults(database)) {
    const { status, unknownSince } = result;
    if (status !== 'unknown' || !unknownSince || now.getTime() - unknownSince.getTime() < dayMilliseconds) continue;
    unread.set(machineName, [...(unread.get(machineName) ?? []), unknownSince]);
  }
  return [...unread].map(([machineName, times]) => ({
    severity: 'warning',
    text: `${machineName}: ${times.length === 1 ? '1 check' : `${times.length} checks`} cannot be read since ${formatMoment(new Date(Math.min(...times.map(Number))))}`,
  }));
}

/** Critical messages since the last summary that did not arrive, or of which Fleet does not know it. */
function listUnconfirmed(database: Reader, now: Date): (Line & { messageId: string })[] {
  const isSinceLastSummary = ({ sentAt, createdAt }: { sentAt: Date | null; createdAt: Date }) =>
    now.getTime() - (sentAt?.getTime() ?? createdAt.getTime() + longestWaitMilliseconds) < dayMilliseconds;
  return listCriticalMessages(database)
    .filter((message) => isUnconfirmed(message, now) && isSinceLastSummary(message))
    .map(({ id, title }) => ({
      severity: 'critical',
      text: `This message may not have arrived: ${title}`,
      messageId: id,
    }));
}

const severityWords: Readonly<Record<CheckSeverity, [one: string, more: string]>> = {
  critical: ['critical', 'critical'],
  warning: ['warning', 'warnings'],
  notice: ['notice', 'notices'],
};

const countSeverities = (lines: Line[]): string =>
  checkSeverities
    .map((severity) => {
      const count = lines.filter((line) => line.severity === severity).length;
      const [one, more] = severityWords[severity];
      return count === 0 ? '' : `${count} ${count === 1 ? one : more}`;
    })
    .filter(Boolean)
    .join(', ');

/** The worst first, and at the end how many had no room. */
function joinLines(lines: Line[]): { body: string; shown: Line[] } {
  const sorted = checkSeverities.flatMap((severity) => lines.filter((line) => line.severity === severity));
  const shown: Line[] = [];
  const texts: string[] = [];
  let left = longestLinesBytes;
  for (const entry of sorted) {
    const { severity, text } = entry;
    const oneLine = cleanText(text).replaceAll('\n', ' ');
    const line = cutText(`${severity === 'critical' ? 'CRITICAL: ' : ''}${oneLine}`, longestLineBytes);
    left -= Buffer.byteLength(line) + 1;
    if (left < 0) break;
    shown.push(entry);
    texts.push(line);
  }
  const hiddenCount = lines.length - shown.length;
  const body = [...texts, ...(hiddenCount > 0 ? [`And ${hiddenCount} more in Fleet`] : [])].join('\n');
  return { body, shown };
}
