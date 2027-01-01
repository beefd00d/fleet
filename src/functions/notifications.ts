import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { formatMoment } from '../server/formatMoment';
import { listMessages } from '../server/notifications/outbox';
import { readTargetAccess, removeTarget, saveTarget, testTarget } from '../server/notifications/targets';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { noInputSchema, notificationFormatInputSchema, notificationTargetChangeSchema } from '../shared';

const refreshMilliseconds = 30_000;

/** The only answer with the addresses in it. Nothing but the page where the owner edits them may use it. */
export const fetchNotifications = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({
    targets: readTargetAccess(getDatabase(), getWebSettings()).map(({ check, ...target }) => ({
      ...target,
      testedAt: check && formatMoment(new Date(check.checkedAt)),
      problem: check?.problem ?? null,
    })),
    messages: listMessages(getDatabase()),
  }));

export type ShownTarget = Awaited<ReturnType<typeof fetchNotifications>>['targets'][number];

export const notificationsQuery = () =>
  queryOptions({
    queryKey: ['notifications'],
    queryFn: () => fetchNotifications(),
    refetchInterval: refreshMilliseconds,
  });

export const saveNotificationTarget = createServerFn({ method: 'POST' })
  .validator(notificationTargetChangeSchema)
  .handler(({ data, context }) => saveTarget(getDatabase(), getWebSettings(), data, actorOf(context)));

export const testNotificationTarget = createServerFn({ method: 'POST' })
  .validator(notificationFormatInputSchema)
  .handler(({ data }) => testTarget(getDatabase(), getWebSettings(), data.format));

export const removeNotificationTarget = createServerFn({ method: 'POST' })
  .validator(notificationFormatInputSchema)
  .handler(({ data, context }) => removeTarget(getDatabase(), getWebSettings(), data.format, actorOf(context)));
