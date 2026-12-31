import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { startRestart, startUpdateRun, startUpdates, startUpdateSchedule } from '../server/jobs/changeJobs';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { saveAutomaticUpdates as save } from '../server/updatesOfMachines/automaticUpdates';
import { listMachineUpdates } from '../server/updatesOfMachines/listMachineUpdates';
import { readMachineUpdates } from '../server/updatesOfMachines/readMachineUpdates';
import { describePreview, planRun } from '../server/updatesOfMachines/updateRun';
import {
  installUpdatesSchema,
  machineIdSchema,
  noInputSchema,
  saveAutomaticUpdatesSchema,
  updateRunSchema,
  type UpdateRunStart,
} from '../shared';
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

const listInOrder = () => listMachineUpdates(getDatabase(), getWebSettings()).machines.map(({ id }) => id);

/** What would be installed on the chosen machines, for the question before it starts. */
export const fetchUpdateRunPreview = createServerFn({ method: 'GET' })
  .validator(updateRunSchema)
  .handler(({ data, context }) =>
    describePreview(
      getDatabase(),
      planRun(getDatabase(), data, { order: listInOrder(), actor: actorOf(context) }),
      getWebSettings(),
    ),
  );

export const updateRunPreviewQuery = (start: UpdateRunStart) =>
  queryOptions({
    queryKey: [...machinesKey, 'updates', 'preview', start],
    queryFn: () => fetchUpdateRunPreview({ data: start }),
    staleTime: 0,
  });

export const installUpdatesOnMachines = createServerFn({ method: 'POST' })
  .validator(updateRunSchema)
  .handler(({ data, context }) =>
    startUpdateRun(getDatabase(), data, {
      actor: actorOf(context),
      settings: getWebSettings(),
      order: listInOrder(),
    }),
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
