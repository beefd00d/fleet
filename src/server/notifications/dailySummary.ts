import { and, eq, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { checkAreas, checkDefinitions, checkSeverities, isCheckKey, type CheckSeverity } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { checkResult, notification } from '../database/schema';
import { listCheckedMachines } from '../machines/checkedMachines';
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
}

/** Puts one message with everything that is open into the outbox. False when there is nothing to say. */
export function writeDailySummary(transaction: Transaction, now = new Date()): boolean {
  const waiting = transaction.select().from(notification).where(isNull(notification.sentAt)).all();
  const waitingForSummary = waiting.filter((row) => !isSentAlone(row));
  const lines = [
    ...listOpenFindings(transaction, now),
    ...listUnansweredMachines(transaction, now),
    ...listUnconfirmed(transaction, now),
    ...waitingForSummary.map(({ severity, title }): Line => ({ severity: severity ?? 'notice', text: title })),
  ];
  if (lines.length === 0) return false;
  const waitingIds = waitingForSummary.map(({ id }) => id);
  transaction.update(notification).set({ sentAt: now }).where(inArray(notification.id, waitingIds)).run();
  return notify(transaction, {
    // The time and not the day, because the owner can ask for another one.
    dedupeKey: `daily_summary ${now.toISOString()}`,
    kind: 'daily_summary',
    severity: null,
    machineId: null,
    title: `Fleet, daily summary: ${countSeverities(lines)}`,
    body: joinLines(lines),
  });
}

/** A critical one that is younger than a day was sent on its own, and is not repeated yet. */
function listOpenFindings(database: Reader, now: Date): Line[] {
  const isNews = (severity: CheckSeverity, firstSeenAt: Date) =>
    severity === 'critical' && now.getTime() - firstSeenAt.getTime() < dayMilliseconds;
  return listResults(database).flatMap(({ machineName, result }) => {
    const { checkKey, status, lastKnownStatus, differences, firstSeenAt } = result;
    // A machine that does not answer hides no open finding.
    const isOpen = status === 'changed' || (status === 'unknown' && lastKnownStatus === 'changed');
    if (!isOpen || !isCheckKey(checkKey)) return [];
    const { title, area } = checkDefinitions[checkKey];
    const place = `${machineName}, ${checkAreas[area]}`;
    if (!differences?.length) {
      const severity = (status === 'unknown' ? result.lastKnownSeverity : null) ?? result.severity;
      return isNews(severity, firstSeenAt) ? [] : [{ severity, text: `${place}: not as it should be: ${title}` }];
    }
    return differences
      .filter((difference) => !isNews(difference.severity, new Date(difference.firstSeenAt)))
      .map(({ severity, meaning, actual }) => ({
        severity,
        text: `${place}: ${meaning}${actual === null ? '' : ` Found: ${actual}`}`,
      }));
  });
}

function listResults(database: Reader) {
  const names = new Map(listCheckedMachines(database).map(({ id, name }) => [id, name ?? 'a machine']));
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
  const counts = new Map<string, number>();
  for (const { machineName, result } of listResults(database)) {
    const { status, unknownSince } = result;
    if (status !== 'unknown' || !unknownSince || now.getTime() - unknownSince.getTime() < dayMilliseconds) continue;
    counts.set(machineName, (counts.get(machineName) ?? 0) + 1);
  }
  return [...counts].map(([machineName, count]) => ({
    severity: 'warning',
    text: `${machineName}: ${count === 1 ? '1 check has' : `${count} checks have`} not worked for more than 24 hours`,
  }));
}

/** Critical messages since the last summary that did not arrive, or of which Fleet does not know it. */
function listUnconfirmed(database: Reader, now: Date): Line[] {
  const before = (milliseconds: number) => new Date(now.getTime() - milliseconds);
  return database
    .select()
    .from(notification)
    .where(
      and(
        eq(notification.severity, 'critical'),
        eq(notification.kind, 'finding'),
        isNotNull(notification.lastError),
        gt(notification.createdAt, before(longestWaitMilliseconds + dayMilliseconds)),
        or(gt(notification.sentAt, before(dayMilliseconds)), isNull(notification.sentAt)),
      ),
    )
    .all()
    .filter(({ sentAt, createdAt }) => sentAt !== null || createdAt < before(longestWaitMilliseconds))
    .map(({ title }) => ({ severity: 'critical', text: `This message may not have arrived: ${title}` }));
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
function joinLines(lines: Line[]): string {
  const sorted = checkSeverities.flatMap((severity) => lines.filter((line) => line.severity === severity));
  const shown: string[] = [];
  let left = longestLinesBytes;
  for (const { severity, text } of sorted) {
    const oneLine = cleanText(text).replaceAll('\n', ' ');
    const line = cutText(`${severity === 'critical' ? 'CRITICAL: ' : ''}${oneLine}`, longestLineBytes);
    left -= Buffer.byteLength(line) + 1;
    if (left < 0) break;
    shown.push(line);
  }
  const hiddenCount = lines.length - shown.length;
  return [...shown, ...(hiddenCount > 0 ? [`And ${hiddenCount} more in Fleet`] : [])].join('\n');
}
