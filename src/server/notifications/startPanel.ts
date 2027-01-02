import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { checkDefinitions, isCheckKey, type CheckKey } from '../../shared';
import { breakInSentences } from '../checks/breakIn';
import type { Database, Reader } from '../database/connection';
import { checkResult, notification } from '../database/schema';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { hasOutageFromBefore } from '../uptime/announced';

export const isUnread = and(isNull(notification.readAt), isNull(notification.dismissedAt));

const panelStartKey = 'notification_panel_started';

type OldMessage = Pick<typeof notification.$inferSelect, 'kind' | 'dedupeKey' | 'createdAt' | 'machineId' | 'body'>;

const titles = new Set<string>(Object.values(checkDefinitions).map(({ title }) => title));

/**
 * Whether a message from before the panel can be about this check: 0.3.0 began each line with the title of its check. A title that has other
 * words now, and lines that were cut off, can be about any.
 */
export function mayBeAboutCheck(body: string, key: CheckKey): boolean {
  const lines = body.split('\n').filter((line) => line !== '' && !breakInSentences.includes(line));
  return lines.some((line) => {
    const title = [...titles].find((one) => line.startsWith(`${one}: `));
    return title === undefined || title === checkDefinitions[key].title;
  });
}

/**
 * Whether what a message from before the panel said may still be so. Not by the time: a finding that changed since then has a new one, and
 * 0.3.0 did not save that it was open before.
 */
function readMayBeOpen(database: Reader) {
  const openChecks = database
    .select({ machineId: checkResult.machineId, key: checkResult.checkKey, differences: checkResult.differences })
    .from(checkResult)
    .where(isNotNull(checkResult.differences))
    .all()
    // No other was told.
    .filter(({ differences }) => differences?.some(({ severity }) => severity === 'critical'));
  return ({ kind, dedupeKey, createdAt, machineId, body }: OldMessage): boolean => {
    // The second says what of an outage is still down.
    if (/^monitor-(down|part):/.test(dedupeKey)) return hasOutageFromBefore(database, createdAt);
    if (kind !== 'finding') return false;
    if (dedupeKey.startsWith('finding:')) {
      return openChecks.some(
        (check) => check.machineId === machineId && isCheckKey(check.key) && mayBeAboutCheck(body, check.key),
      );
    }
    // Of the others nothing says whether they are over.
    return true;
  };
}

/**
 * Once for each database, before the first page and the first task: the panel came with an update, and what was told before it is no news. It
 * stays in the panel as read, and what may still be open stays unread. A message that says which findings it is about came after the panel.
 */
export function startPanel(database: Database, now = new Date()) {
  database.transaction(
    (transaction) => {
      if (readSavedSetting(transaction, panelStartKey, z.iso.datetime()) !== null) return;
      const mayBeOpen = readMayBeOpen(transaction);
      const overIds = transaction
        .select({
          id: notification.id,
          kind: notification.kind,
          dedupeKey: notification.dedupeKey,
          createdAt: notification.createdAt,
          machineId: notification.machineId,
          body: notification.body,
        })
        .from(notification)
        .where(and(isUnread, isNull(notification.findings)))
        .all()
        .filter((message) => !mayBeOpen(message))
        .map(({ id }) => id);
      for (const id of overIds)
        transaction.update(notification).set({ readAt: now }).where(eq(notification.id, id)).run();
      writeSavedSetting(transaction, panelStartKey, now.toISOString());
    },
    { behavior: 'immediate' },
  );
}
