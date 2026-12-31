import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import {
  cancelJob as cancel,
  runJobAgain as runAgain,
  startHostKeyReading as readKey,
  startLoginTest as testLogin,
  startSetup as start,
} from '../server/jobs/changeJobs';
import { listMachineJobs, readJob, readJobLog } from '../server/jobs/readJobs';
import { readSetupPlan } from '../server/jobs/setupPlan';
import { lookUpTailnetAddresses } from '../server/integrations/tailnetNames';
import {
  createJoinKey as makeJoinKey,
  findOnTailnet as findJoined,
  suggestTailnetAddress,
} from '../server/machines/tailnet';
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
  type JobSummary,
} from '../shared';
import { machinesKey } from './machines';

/** The pages follow a job while it waits or runs. */
const pollMilliseconds = 1000;
/** At once, but not without a pause in which the page can be used. */
const nextPartMilliseconds = 50;

export const isUnfinished = ({ state }: JobSummary) => state === 'queued' || state === 'running';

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
    refetchInterval: ({ state }) => (state.data?.some(isUnfinished) ? pollMilliseconds : false),
  });

export const jobQuery = (jobId: string) =>
  queryOptions({
    queryKey: ['jobs', jobId],
    queryFn: () => fetchJob({ data: { jobId } }),
    // Also while there is no answer yet, so that a page does not wait for ever after a failed request.
    refetchInterval: ({ state }) => (state.data === undefined || state.data?.isActive ? pollMilliseconds : false),
  });

/** Everything read so far. Asking again gets only what is new and adds it. A long log comes in parts. */
export const jobLogQuery = (jobId: string, queryClient: QueryClient, isActive = false) => {
  const queryKey = ['jobs', jobId, 'log'];
  return queryOptions({
    queryKey,
    queryFn: async (): Promise<JobLog> => {
      const before = queryClient.getQueryData<JobLog>(queryKey);
      const { lines, ...rest } = await fetchJobLog({ data: { jobId, after: before?.cursor ?? null } });
      return { lines: [...(before?.lines ?? []), ...lines], ...rest };
    },
    refetchInterval: ({ state }) => {
      if (state.data?.hasMore) return nextPartMilliseconds;
      return isActive ? pollMilliseconds : false;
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

/** The same input as `startSetup`. The job tries the login and changes nothing. `JobPage.failureReason` says what is wrong. */
export const startLoginTest = createServerFn({ method: 'POST' })
  .validator(startSetupSchema)
  .handler(({ data, context }) =>
    testLogin(getDatabase(), data, { actor: actorOf(context), settings: getWebSettings() }),
  );

/** The steps of a setup, with those that the job will skip. */
export const fetchSetupPlan = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readSetupPlan(getDatabase(), data.machineId, getWebSettings()));

export const setupPlanQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'setup-plan'],
    queryFn: () => fetchSetupPlan({ data: { machineId } }),
  });

/** The answer has a secret that is shown once, so call it directly and never through a query. */
export const createJoinKey = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data }) => makeJoinKey(getDatabase(), data.machineId, getWebSettings()));

/** After the owner ran the command that joins the machine. */
export const findOnTailnet = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) =>
    findJoined(getDatabase(), {
      machineId: data.machineId,
      actor: actorOf(context),
      lookUp: lookUpTailnetAddresses,
    }),
  );

/** For a machine that does not answer on its public address. */
export const fetchTailnetSuggestion = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => suggestTailnetAddress(getDatabase(), { ...data, lookUp: lookUpTailnetAddresses }));

export const tailnetSuggestionQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'tailnet-suggestion'],
    queryFn: () => fetchTailnetSuggestion({ data: { machineId } }),
    // The machine can join while the page is open.
    staleTime: 0,
  });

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
