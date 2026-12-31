import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { requestTask } from '../server/schedules/schedules';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { describeTrueNas } from '../server/trueNas/describeTrueNas';
import { removeTrueNasAccess, saveTrueNasAccess, trustTrueNasCertificate } from '../server/trueNas/trueNasAccess';
import { machineIdSchema, noInputSchema, saveTrueNasAccessSchema, trustCertificateSchema } from '../shared';
import { machinesKey } from './machines';
import { refreshMilliseconds } from './monitoring';

const refreshWhileReadingMilliseconds = 3000;

/** Never has the key. */
export const fetchTrueNas = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => describeTrueNas(getDatabase(), getWebSettings(), data.machineId));

export const trueNasQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'truenas'],
    queryFn: () => fetchTrueNas({ data: { machineId } }),
    refetchInterval: ({ state }) => (state.data?.isReading ? refreshWhileReadingMilliseconds : refreshMilliseconds),
  });

export const saveAccessToTrueNas = createServerFn({ method: 'POST' })
  .validator(saveTrueNasAccessSchema)
  .handler(({ data, context }) => saveTrueNasAccess(getDatabase(), getWebSettings(), data, actorOf(context)));

export const trustCertificateOfTrueNas = createServerFn({ method: 'POST' })
  .validator(trustCertificateSchema)
  .handler(({ data, context }) => trustTrueNasCertificate(getDatabase(), getWebSettings(), data, actorOf(context)));

export const removeAccessToTrueNas = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) =>
    removeTrueNasAccess(getDatabase(), getWebSettings(), data.machineId, actorOf(context)),
  );

/** The worker reads within a few seconds, and the page shows the result by itself. */
export const readTrueNasNow = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => {
    requestTask(getDatabase(), { taskKey: 'truenas_read', machineId: null, actor: actorOf(context) });
    return { ok: true as const };
  });
