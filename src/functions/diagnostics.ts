import { keepPreviousData, queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { listMachineChoices, listRuns, readDiagnostics } from '../server/diagnostics/readDiagnostics';
import { saveFormChange } from '../server/savedSettings';
import { actorOf } from '../server/signIn/actorOf';
import { readWorkLimits, saveWorkLimits } from '../server/workLimits';
import {
  diagnosticsRequestSchema,
  formChangeSchema,
  noInputSchema,
  runsRequestSchema,
  workLimitsSchema,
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
