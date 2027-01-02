import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { startLogJob } from '../server/jobs/changeJobs';
import { readLogDelivery } from '../server/logServers/readLogDelivery';
import { startSendingFromAll } from '../server/logServers/startSending';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { machineIdSchema, noInputSchema } from '../shared';

export const fetchLogDelivery = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readLogDelivery(getDatabase(), getWebSettings()));

export const logDeliveryQuery = () =>
  queryOptions({ queryKey: ['integrations', 'log-servers'], queryFn: () => fetchLogDelivery() });

export type ShownLogDelivery = Awaited<ReturnType<typeof fetchLogDelivery>>;

const optionsOf = (context: Parameters<typeof actorOf>[0]) => ({ actor: actorOf(context), settings: getWebSettings() });

export const startLogServer = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) => startLogJob(getDatabase(), 'deploy_log_server', data.machineId, optionsOf(context)));

export const startLogTest = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) => startLogJob(getDatabase(), 'test_log_servers', data.machineId, optionsOf(context)));

/** One job for each machine that Fleet can log in to. */
export const sendFromAllMachines = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => startSendingFromAll(getDatabase(), optionsOf(context)));
