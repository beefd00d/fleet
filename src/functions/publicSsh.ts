import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { startLockdown as start, turnOffFirstLogin as turnOff } from '../server/jobs/changeJobs';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { readPublicSsh } from '../server/ssh/publicSsh';
import { machineIdSchema, startLockdownSchema, turnOffFirstLoginSchema } from '../shared';
import { machinesKey } from './machines';

export const fetchPublicSsh = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readPublicSsh(getDatabase(), data.machineId, getWebSettings()));

export const publicSshQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'public-ssh'],
    queryFn: () => fetchPublicSsh({ data: { machineId } }),
  });

export const startLockdown = createServerFn({ method: 'POST' })
  .validator(startLockdownSchema)
  .handler(({ data, context }) => start(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }));

export const turnOffFirstLogin = createServerFn({ method: 'POST' })
  .validator(turnOffFirstLoginSchema)
  .handler(({ data, context }) =>
    turnOff(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }),
  );
