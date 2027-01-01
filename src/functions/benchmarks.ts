import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import {
  readBenchmarkSettings,
  saveBenchmarkChoice,
  saveBenchmarkSettings,
} from '../server/benchmarks/benchmarkSettings';
import { startBenchmark as start } from '../server/benchmarks/queueBenchmark';
import { readBenchmarks } from '../server/benchmarks/readBenchmarks';
import { getDatabase } from '../server/database';
import { saveFormChange } from '../server/savedSettings';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import {
  benchmarkSettingsSchema,
  formChangeSchema,
  machineIdSchema,
  noInputSchema,
  saveBenchmarkChoiceSchema,
} from '../shared';
import { machinesKey } from './machines';
import { refreshMilliseconds } from './monitoring';

export const fetchBenchmarks = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readBenchmarks(getDatabase(), data.machineId, getWebSettings()));

export const benchmarksQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'benchmarks'],
    queryFn: () => fetchBenchmarks({ data: { machineId } }),
    refetchInterval: refreshMilliseconds,
  });

export const startBenchmark = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) =>
    start(getDatabase(), data.machineId, { actor: actorOf(context), settings: getWebSettings() }),
  );

export const chooseForBenchmarks = createServerFn({ method: 'POST' })
  .validator(saveBenchmarkChoiceSchema)
  .handler(({ data, context }) => saveBenchmarkChoice(getDatabase(), data, actorOf(context)));

export const fetchBenchmarkSettings = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readBenchmarkSettings(getDatabase()));

export const benchmarkSettingsQuery = () =>
  queryOptions({ queryKey: ['benchmarkSettings'], queryFn: () => fetchBenchmarkSettings() });

export const saveSettingsOfBenchmarks = createServerFn({ method: 'POST' })
  .validator(formChangeSchema(benchmarkSettingsSchema))
  .handler(({ data, context }) =>
    saveFormChange(data, readBenchmarkSettings(getDatabase()), (settings) =>
      saveBenchmarkSettings(getDatabase(), settings, actorOf(context)),
    ),
  );
