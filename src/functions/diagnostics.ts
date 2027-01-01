import { keepPreviousData, queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { listMachineChoices, listRuns, readDiagnostics } from '../server/diagnostics/readDiagnostics';
import { readRunningAtOnce } from '../server/diagnostics/readRunningAtOnce';
import { readRunPoints } from '../server/diagnostics/readRunPoints';
import { readWorkTimes } from '../server/diagnostics/readWorkTimes';
import { saveFormChange } from '../server/savedSettings';
import { actorOf } from '../server/signIn/actorOf';
import { readWorkLimits, saveWorkLimits } from '../server/workLimits';
import {
  diagnosticsRequestSchema,
  formChangeSchema,
  graphRequestSchema,
  noInputSchema,
  runPointsRequestSchema,
  runsRequestSchema,
  workLimitsSchema,
  type DiagnosticsRequest,
  type GraphRequest,
  type RunPointsRequest,
  type RunsRequest,
} from '../shared';

const fetchDiagnostics = createServerFn({ method: 'GET' })
  .validator(diagnosticsRequestSchema)
  .handler(({ data }) => readDiagnostics(getDatabase(), data));

export const diagnosticsQuery = (request: DiagnosticsRequest) =>
  queryOptions({
    queryKey: ['diagnostics', request],
    queryFn: () => fetchDiagnostics({ data: request }),
  });

const fetchRuns = createServerFn({ method: 'GET' })
  .validator(runsRequestSchema)
  .handler(({ data }) => listRuns(getDatabase(), data));

export const runsQuery = (request: RunsRequest) =>
  queryOptions({
    queryKey: ['diagnostics', 'runs', request],
    queryFn: () => fetchRuns({ data: request }),
    placeholderData: keepPreviousData,
  });

const fetchWorkTimes = createServerFn({ method: 'GET' })
  .validator(graphRequestSchema)
  .handler(({ data }) => readWorkTimes(getDatabase(), data));

export const workTimesQuery = ({ period }: GraphRequest) =>
  queryOptions({
    queryKey: ['diagnostics', 'work-times', period],
    queryFn: () => fetchWorkTimes({ data: { period } }),
  });

const fetchRunningAtOnce = createServerFn({ method: 'GET' })
  .validator(graphRequestSchema)
  .handler(({ data }) => readRunningAtOnce(getDatabase(), data));

export const runningAtOnceQuery = ({ period }: GraphRequest) =>
  queryOptions({
    queryKey: ['diagnostics', 'running-at-once', period],
    queryFn: () => fetchRunningAtOnce({ data: { period } }),
  });

const fetchRunPoints = createServerFn({ method: 'GET' })
  .validator(runPointsRequestSchema)
  .handler(({ data }) => readRunPoints(getDatabase(), data));

export const runPointsQuery = (request: RunPointsRequest) =>
  queryOptions({
    queryKey: ['diagnostics', 'run-points', request],
    queryFn: () => fetchRunPoints({ data: request }),
  });

const fetchDiagnosticsSetup = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({ limits: readWorkLimits(getDatabase()), machines: listMachineChoices(getDatabase()) }));

export const diagnosticsSetupQuery = () =>
  queryOptions({ queryKey: ['diagnostics', 'setup'], queryFn: () => fetchDiagnosticsSetup() });

export const changeWorkLimits = createServerFn({ method: 'POST' })
  .validator(formChangeSchema(workLimitsSchema))
  .handler(({ data, context }) =>
    saveFormChange(data, readWorkLimits(getDatabase()), (limits) => {
      saveWorkLimits(getDatabase(), limits, actorOf(context));
      return { ok: true };
    }),
  );
