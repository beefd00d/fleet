import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { describeErrors, startErrorReading } from '../server/logs/describeErrors';
import { hideError, showError } from '../server/logs/ignoreRules';
import { actorOf } from '../server/signIn/actorOf';
import { hideErrorSchema, ignoreRuleIdSchema, machineIdSchema } from '../shared';
import { machinesKey } from './machines';
import { refreshMilliseconds } from './monitoring';

const refreshWhileWorkingMilliseconds = 1500;

export const fetchLogErrors = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => describeErrors(getDatabase(), data.machineId));

export const logErrorsQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'logErrors'],
    queryFn: () => fetchLogErrors({ data: { machineId } }),
    refetchInterval: ({ state }) =>
      state.data?.isReading || state.data?.isCounting ? refreshWhileWorkingMilliseconds : refreshMilliseconds,
  });

export const readErrorsOfMachine = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data }) => startErrorReading(getDatabase(), data.machineId));

export const hideErrorOfLogs = createServerFn({ method: 'POST' })
  .validator(hideErrorSchema)
  .handler(({ data, context }) => hideError(getDatabase(), data, actorOf(context)));

export const showErrorOfLogs = createServerFn({ method: 'POST' })
  .validator(ignoreRuleIdSchema)
  .handler(({ data, context }) => showError(getDatabase(), data, actorOf(context)));
