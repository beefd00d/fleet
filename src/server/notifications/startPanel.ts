import { and, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../database/connection';
import { notification } from '../database/schema';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

export const isUnread = and(isNull(notification.readAt), isNull(notification.dismissedAt));

const panelStartKey = 'notification_panel_started';

/**
 * Once for each database, before the first page: the panel came with an update, and what was told before it is no news. It stays in the panel
 * as read. A message that says which findings it is about came after the panel.
 */
export function startPanel(database: Database, now = new Date()) {
  database.transaction(
    (transaction) => {
      if (readSavedSetting(transaction, panelStartKey, z.iso.datetime()) !== null) return;
      transaction
        .update(notification)
        .set({ readAt: now })
        .where(and(isUnread, isNull(notification.findings)))
        .run();
      writeSavedSetting(transaction, panelStartKey, now.toISOString());
    },
    { behavior: 'immediate' },
  );
}
