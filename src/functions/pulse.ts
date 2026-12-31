import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { describePulseAccess, removePulseAccess, savePulseAccess } from '../server/integrations/pulseAccess';
import { startPulseInstallation as start } from '../server/jobs/changeJobs';
import { readPulseUsage } from '../server/machines/pulseUsage';
import { requestTask } from '../server/schedules/schedules';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { machineIdSchema, noInputSchema, pulseAccessSchema } from '../shared';
import { machinesKey } from './machines';
import { refreshMilliseconds } from './monitoring';

/** Never has the tokens. */
export const fetchPulseAccess = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => describePulseAccess(getWebSettings()));

export const pulseQuery = () =>
  queryOptions({ queryKey: ['integrations', 'pulse'], queryFn: () => fetchPulseAccess() });

export const saveAccessToPulse = createServerFn({ method: 'POST' })
  .validator(pulseAccessSchema)
  .handler(({ data, context }) => savePulseAccess(getDatabase(), getWebSettings(), data, actorOf(context)));

export const removeAccessToPulse = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => removePulseAccess(getDatabase(), getWebSettings(), actorOf(context)));

/** The worker reads Pulse within a few seconds, and the state of the service then has the result. */
export const readPulseNow = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => {
    requestTask(getDatabase(), { taskKey: 'pulse_read', machineId: null, actor: actorOf(context) });
    return { ok: true as const };
  });

export const fetchPulseUsage = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readPulseUsage(getDatabase(), data.machineId, getWebSettings()));

export const pulseUsageQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'pulse-usage'],
    queryFn: () => fetchPulseUsage({ data: { machineId } }),
    refetchInterval: refreshMilliseconds,
  });

export const startPulseInstallation = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) =>
    start(getDatabase(), data.machineId, { actor: actorOf(context), settings: getWebSettings() }),
  );
