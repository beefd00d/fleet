import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import {
  deleteMonitor,
  pauseAlerts,
  readMonitorTry,
  saveMonitor,
  startMonitorTry,
  switchMonitor,
} from '../server/uptime/changeMonitors';
import { readMonitorChoices } from '../server/uptime/readMonitorChoices';
import { readUptime } from '../server/uptime/readUptime';
import {
  idSchema,
  monitorCheckSchema,
  monitorIdSchema,
  noInputSchema,
  pauseAlertsSchema,
  saveMonitorSchema,
  switchMonitorSchema,
} from '../shared';
import { refreshMilliseconds } from './monitoring';

const tryPollMilliseconds = 1000;

/** Without a machine: every monitor. */
export const fetchUptime = createServerFn({ method: 'GET' })
  .validator(z.strictObject({ machineId: idSchema.nullable() }))
  .handler(({ data: { machineId } }) =>
    readUptime(getDatabase(), getWebSettings(), machineId === null ? {} : { machineId }),
  );

export const uptimeQuery = (machineId: string | null = null) =>
  queryOptions({
    queryKey: ['uptime', machineId],
    queryFn: () => fetchUptime({ data: { machineId } }),
    refetchInterval: refreshMilliseconds,
  });

export const fetchMonitorChoices = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readMonitorChoices(getDatabase(), getWebSettings().FLEET_ADMIN_USER));

export const monitorChoicesQuery = () =>
  queryOptions({ queryKey: ['monitorChoices'], queryFn: () => fetchMonitorChoices() });

export const saveMonitorSettings = createServerFn({ method: 'POST' })
  .validator(saveMonitorSchema)
  .handler(({ data, context }) => saveMonitor(getDatabase(), data, actorOf(context)));

export const removeMonitor = createServerFn({ method: 'POST' })
  .validator(monitorIdSchema)
  .handler(({ data, context }) => deleteMonitor(getDatabase(), data.monitorId, actorOf(context)));

export const turnMonitor = createServerFn({ method: 'POST' })
  .validator(switchMonitorSchema)
  .handler(({ data, context }) => switchMonitor(getDatabase(), data, actorOf(context)));

export const pauseMonitorAlerts = createServerFn({ method: 'POST' })
  .validator(pauseAlertsSchema)
  .handler(({ data, context }) => pauseAlerts(getDatabase(), data, actorOf(context)));

export const tryMonitorSettings = createServerFn({ method: 'POST' })
  .validator(monitorCheckSchema)
  .handler(({ data }) => startMonitorTry(getDatabase(), data));

export const fetchMonitorTry = createServerFn({ method: 'GET' })
  .validator(z.strictObject({ jobId: idSchema }))
  .handler(({ data }) => readMonitorTry(getDatabase(), data.jobId));

export const monitorTryQuery = (jobId: string) =>
  queryOptions({
    queryKey: ['monitorTry', jobId],
    queryFn: () => fetchMonitorTry({ data: { jobId } }),
    refetchInterval: ({ state }) => (state.data && !state.data.isFinished ? tryPollMilliseconds : false),
  });
