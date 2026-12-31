import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { startRestart, startUpdates, startUpdateSchedule } from '../server/jobs/changeJobs';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { saveAutomaticUpdates as save } from '../server/updatesOfMachines/automaticUpdates';
import { listMachineUpdates } from '../server/updatesOfMachines/listMachineUpdates';
import { readMachineUpdates } from '../server/updatesOfMachines/readMachineUpdates';
import { installUpdatesSchema, machineIdSchema, noInputSchema, saveAutomaticUpdatesSchema } from '../shared';
import { machinesKey } from './machines';
import { refreshMilliseconds } from './monitoring';

export const fetchAllMachineUpdates = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listMachineUpdates(getDatabase(), getWebSettings()));

export const allMachineUpdatesQuery = () =>
  queryOptions({
    queryKey: [...machinesKey, 'updates'],
    queryFn: () => fetchAllMachineUpdates(),
    refetchInterval: refreshMilliseconds,
  });

export const fetchMachineUpdates = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readMachineUpdates(getDatabase(), data.machineId, getWebSettings()));

export const machineUpdatesQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'updates'],
    queryFn: () => fetchMachineUpdates({ data: { machineId } }),
  });

export const installMachineUpdates = createServerFn({ method: 'POST' })
  .validator(installUpdatesSchema)
  .handler(({ data, context }) =>
    startUpdates(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }),
  );

export const restartMachine = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) =>
    startRestart(getDatabase(), data.machineId, { actor: actorOf(context), settings: getWebSettings() }),
  );

/** The page says so when the job that brings it to the machine cannot start now. */
export const saveAutomaticUpdates = createServerFn({ method: 'POST' })
  .validator(saveAutomaticUpdatesSchema)
  .handler(({ data, context }) => save(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }));

/** Tries again to bring the saved schedule to the machine. */
export const applyAutomaticUpdates = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) =>
    startUpdateSchedule(getDatabase(), data.machineId, { actor: actorOf(context), settings: getWebSettings() }),
  );
