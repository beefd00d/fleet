import { keepPreviousData, queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { listMachineChoices, listRuns, readDiagnostics } from '../server/diagnostics/readDiagnostics';
import { readPollPoints } from '../server/diagnostics/readPolls';
import { readRunningAtOnce } from '../server/diagnostics/readRunningAtOnce';
import { readRunPoints } from '../server/diagnostics/readRunPoints';
import { readWorkTimes } from '../server/diagnostics/readWorkTimes';
import {
  diagnosticsRequestSchema,
  graphRequestSchema,
  noInputSchema,
  pollPointsRequestSchema,
  runPointsRequestSchema,
  runsRequestSchema,
  type DiagnosticsRequest,
  type GraphRequest,
  type PollPointsRequest,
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

const fetchPollPoints = createServerFn({ method: 'GET' })
  .validator(pollPointsRequestSchema)
  .handler(({ data }) => readPollPoints(getDatabase(), data));

export const pollPointsQuery = (request: PollPointsRequest) =>
  queryOptions({
    queryKey: ['diagnostics', 'poll-points', request],
    queryFn: () => fetchPollPoints({ data: request }),
  });

const fetchDiagnosticsSetup = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({ machines: listMachineChoices(getDatabase()) }));

export const diagnosticsSetupQuery = () =>
  queryOptions({ queryKey: ['diagnostics', 'setup'], queryFn: () => fetchDiagnosticsSetup() });
