import { z } from 'zod';
import { idSchema } from '../../shared';
import type { Reader } from '../database/connection';
import { readSavedSetting } from '../savedSettings';

export const announcementsKey = 'uptime_announcements';
/** An outage that the owner has a message about, until the message that it is over. */
const announcementSchema = z.object({
  /** Of its first incident. */
  key: z.string(),
  /** Set when the message was about all monitors of a machine. */
  machineId: idSchema.nullable(),
  startedAt: z.number(),
  monitorIds: z.array(idSchema),
  incidentIds: z.array(idSchema),
});
export type Announcement = z.infer<typeof announcementSchema>;

export const readAnnouncements = (database: Reader) =>
  readSavedSetting(database, announcementsKey, z.array(announcementSchema)) ?? [];

/** Whether an outage lasts that had begun by then. Its key cannot say it: what is left of one that ended in part gets another. */
export const hasOutageFromBefore = (database: Reader, moment: Date) =>
  readAnnouncements(database).some(({ startedAt }) => startedAt <= moment.getTime());
