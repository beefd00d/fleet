import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import {
  cancelJob as cancel,
  runJobAgain as runAgain,
  startHostKeyReading as readKey,
  startSetup as start,
} from '../server/jobs/changeJobs';
import { listMachineJobs, readJob, readJobLog } from '../server/jobs/readJobs';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { readMachineAccess } from '../server/ssh/access';
import {
  jobIdSchema,
  machineIdSchema,
  readJobLogSchema,
  runJobAgainSchema,
  startHostKeyReadingSchema,
  startSetupSchema,
  type JobLog,
} from '../shared';
import { machinesKey } from './machines';

/** The pages follow a job while it waits or runs. */
const pollMilliseconds = 1000;

export const fetchMachineAccess = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readMachineAccess(getDatabase(), data.machineId, getWebSettings()));

export const fetchMachineJobs = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => listMachineJobs(getDatabase(), data.machineId));

export const fetchJob = createServerFn({ method: 'GET' })
  .validator(jobIdSchema)
  .handler(({ data }) => readJob(getDatabase(), data.jobId, getWebSettings().FLEET_ADMIN_USER));

export const fetchJobLog = createServerFn({ method: 'GET' })
  .validator(readJobLogSchema)
  .handler(({ data }) => readJobLog(getDatabase(), data.jobId, data.after));

export const machineAccessQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'access'],
    queryFn: () => fetchMachineAccess({ data: { machineId } }),
  });

export const machineJobsQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'jobs'],
    queryFn: () => fetchMachineJobs({ data: { machineId } }),
    refetchInterval: ({ state }) =>
      state.data?.some((job) => job.state === 'queued' || job.state === 'running') ? pollMilliseconds : false,
  });

export const jobQuery = (jobId: string) =>
  queryOptions({
    queryKey: ['jobs', jobId],
    queryFn: () => fetchJob({ data: { jobId } }),
    refetchInterval: ({ state }) => (state.data?.isActive ? pollMilliseconds : false),
  });

/** Everything read so far. Asking again gets only what is new and adds it. */
export const jobLogQuery = (jobId: string, queryClient: QueryClient) => {
  const queryKey = ['jobs', jobId, 'log'];
  return queryOptions({
    queryKey,
    queryFn: async (): Promise<JobLog> => {
      const before = queryClient.getQueryData<JobLog>(queryKey);
      const { lines, cursor } = await fetchJobLog({ data: { jobId, after: before?.cursor ?? null } });
      return { lines: [...(before?.lines ?? []), ...lines], cursor };
    },
  });
};

export const startHostKeyReading = createServerFn({ method: 'POST' })
  .validator(startHostKeyReadingSchema)
  .handler(({ data, context }) =>
    readKey(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }),
  );

export const startSetup = createServerFn({ method: 'POST' })
  .validator(startSetupSchema)
  .handler(({ data, context }) => start(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }));

export const cancelJob = createServerFn({ method: 'POST' })
  .validator(jobIdSchema)
  .handler(({ data, context }) =>
    cancel(getDatabase(), data.jobId, { actor: actorOf(context), settings: getWebSettings() }),
  );

export const runJobAgain = createServerFn({ method: 'POST' })
  .validator(runJobAgainSchema)
  .handler(({ data, context }) =>
    runAgain(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }),
  );
