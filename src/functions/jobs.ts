import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { createJobsStandIn } from '../server/jobs/jobsStandIn';
import { readSetupPlan } from '../server/jobs/setupPlan';
import { getWebSettings } from '../server/settings';
import { jobIdSchema, machineIdSchema, startHostKeyReadingSchema, startSetupSchema, type JobSummary } from '../shared';

let standIn: ReturnType<typeof createJobsStandIn> | undefined;
const getEngine = () => (standIn ??= createJobsStandIn({ isProduction: getWebSettings().NODE_ENV === 'production' }));

export const fetchMachineAccess = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => getEngine().readMachineAccess(getDatabase(), data.machineId));

export const startHostKeyReading = createServerFn({ method: 'POST' })
  .validator(startHostKeyReadingSchema)
  .handler(({ data }) => getEngine().startHostKeyReading(getDatabase(), data));

export const startSetup = createServerFn({ method: 'POST' })
  .validator(startSetupSchema)
  .handler(({ data }) => getEngine().startSetup(getDatabase(), data));

export const fetchJob = createServerFn({ method: 'GET' })
  .validator(jobIdSchema)
  .handler(({ data }) => getEngine().readJob(data.jobId));

export const fetchMachineJobs = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => getEngine().listMachineJobs(data.machineId));

export const cancelJob = createServerFn({ method: 'POST' })
  .validator(jobIdSchema)
  .handler(({ data }) => getEngine().cancelJob(data.jobId));

/** Not in the contract of jobs. The answer holds a secret, so call it directly and never through a query. */
export const createJoinKey = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data }) => getEngine().createJoinKey(getDatabase(), data.machineId));

/** Not in the contract of jobs. */
export const fetchSetupPlan = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => {
    const { FLEET_BASE_DOMAIN: baseDomain, FLEET_ADMIN_USER: adminUser } = getWebSettings();
    return readSetupPlan(getDatabase(), data.machineId, {
      services: getEngine().readConnectedServices(),
      baseDomain,
      adminUser,
    });
  });

const jobsKey = ['jobs'];
const activeJobMilliseconds = 1000;
const otherJobMilliseconds = 5000;

export const isUnfinished = ({ state }: JobSummary) => state === 'queued' || state === 'running';

export const machineAccessQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...jobsKey, 'access', machineId],
    queryFn: () => fetchMachineAccess({ data: { machineId } }),
  });

export const setupPlanQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...jobsKey, 'plan', machineId],
    queryFn: () => fetchSetupPlan({ data: { machineId } }),
  });

export const machineJobsQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...jobsKey, 'machine', machineId],
    queryFn: () => fetchMachineJobs({ data: { machineId } }),
    refetchInterval: ({ state }) => (state.data?.some(isUnfinished) ? otherJobMilliseconds : false),
  });

/** Asks again for as long as the job is active, and while Fleet does not answer. */
export const jobQuery = (jobId: string) =>
  queryOptions({
    queryKey: [...jobsKey, 'job', jobId],
    queryFn: () => fetchJob({ data: { jobId } }),
    refetchInterval: ({ state }) => (state.data === undefined || state.data?.isActive ? activeJobMilliseconds : false),
  });
