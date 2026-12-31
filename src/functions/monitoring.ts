import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { readIntegrationHealth } from '../server/integrations/integrationHealth';
import { readHealthLimits, saveHealthLimits } from '../server/machines/healthLimits';
import { linkItem, readDiscovered, setIgnored, unlinkItem } from '../server/matching/discovered';
import { actorOf } from '../server/signIn/actorOf';
import {
  discoveredItemIdSchema,
  healthLimitsSchema,
  linkIdSchema,
  linkItemSchema,
  monitoringServices,
  noInputSchema,
  type MonitoringService,
} from '../shared';

/** As often as the fastest poll. */
export const refreshMilliseconds = 30_000;

export const fetchServiceHealth = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() =>
    (Object.keys(monitoringServices) as MonitoringService[]).map((service) => ({
      ...readIntegrationHealth(getDatabase(), service),
      label: monitoringServices[service],
    })),
  );

export const serviceHealthQuery = () =>
  queryOptions({
    queryKey: ['serviceHealth'],
    queryFn: () => fetchServiceHealth(),
    refetchInterval: refreshMilliseconds,
  });

export const fetchDiscovered = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readDiscovered(getDatabase()));

export const discoveredQuery = () =>
  queryOptions({ queryKey: ['discovered'], queryFn: () => fetchDiscovered(), refetchInterval: refreshMilliseconds });

export const linkDiscovered = createServerFn({ method: 'POST' })
  .validator(linkItemSchema)
  .handler(({ data, context }) => linkItem(getDatabase(), data, actorOf(context)));

export const unlinkDiscovered = createServerFn({ method: 'POST' })
  .validator(linkIdSchema)
  .handler(({ data, context }) => unlinkItem(getDatabase(), data.linkId, actorOf(context)));

export const ignoreDiscovered = createServerFn({ method: 'POST' })
  .validator(discoveredItemIdSchema)
  .handler(({ data, context }) => setIgnored(getDatabase(), data.itemId, true, actorOf(context)));

export const restoreDiscovered = createServerFn({ method: 'POST' })
  .validator(discoveredItemIdSchema)
  .handler(({ data, context }) => setIgnored(getDatabase(), data.itemId, false, actorOf(context)));

export const fetchHealthLimits = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readHealthLimits(getDatabase()));

export const healthLimitsQuery = () => queryOptions({ queryKey: ['healthLimits'], queryFn: () => fetchHealthLimits() });

export const saveLimits = createServerFn({ method: 'POST' })
  .validator(healthLimitsSchema)
  .handler(({ data, context }) => saveHealthLimits(getDatabase(), data, actorOf(context)));
