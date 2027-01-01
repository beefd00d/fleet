import { keepPreviousData, queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { listMachineChoices, listRuns, readDiagnostics } from '../server/diagnostics/readDiagnostics';
import {
  diagnosticsRequestSchema,
  noInputSchema,
  runsRequestSchema,
  type DiagnosticsRequest,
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

const fetchDiagnosticsSetup = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({ machines: listMachineChoices(getDatabase()) }));

export const diagnosticsSetupQuery = () =>
  queryOptions({ queryKey: ['diagnostics', 'setup'], queryFn: () => fetchDiagnosticsSetup() });
