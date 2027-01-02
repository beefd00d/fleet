import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Reader } from '../database/connection';
import { checkResult, notification } from '../database/schema';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { isOutageAnnounced } from '../uptime/announced';

export const isUnread = and(isNull(notification.readAt), isNull(notification.dismissedAt));

const panelStartKey = 'notification_panel_started';

type OldMessage = Pick<typeof notification.$inferSelect, 'kind' | 'dedupeKey'>;

/**
 * Whether what a message from before the panel said may still be so. The key of one about checks has the moment of its check, which is also
 * when its findings were first seen.
 */
function readMayBeOpen(database: Reader) {
  const openKeys = database
    .select({ machineId: checkResult.machineId, differences: checkResult.differences })
    .from(checkResult)
    .where(isNotNull(checkResult.differences))
    .all()
    .flatMap(({ machineId, differences }) =>
      (differences ?? [])
        // No other was told.
        .filter(({ severity }) => severity === 'critical')
        .flatMap(({ firstSeenAt, openSince }) =>
          [firstSeenAt, openSince ?? firstSeenAt].map((seenAt) => `finding:${machineId}:${seenAt}:`),
        ),
    );
  return ({ kind, dedupeKey }: OldMessage): boolean => {
    if (kind !== 'finding') return false;
    if (dedupeKey.startsWith('finding:')) return openKeys.some((key) => dedupeKey.startsWith(key));
    if (dedupeKey.startsWith('monitor-down:'))
      return isOutageAnnounced(database, dedupeKey.replace('monitor-down:', ''));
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
        .select({ id: notification.id, kind: notification.kind, dedupeKey: notification.dedupeKey })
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
