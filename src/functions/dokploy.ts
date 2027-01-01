import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { describeDokploy, removeKeys } from '../server/dokploy/dokployKeys';
import { startKeyTest } from '../server/dokploy/startKeyTest';
import { suggestRecords } from '../server/dokploy/suggestRecords';
import { readDokployOfMachine } from '../server/dokploy/registration';
import { startRegistration } from '../server/jobs/changeJobs';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { dokployKeysSchema, machineIdSchema, noInputSchema } from '../shared';
import { machinesKey } from './machines';

/** Never has the keys. */
export const fetchDokploy = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => describeDokploy(getDatabase(), getWebSettings()));

export const dokployQuery = () =>
  queryOptions({ queryKey: ['integrations', 'dokploy'], queryFn: () => fetchDokploy() });

/** Starts the job that tests and then saves them. */
export const saveKeysOfDokploy = createServerFn({ method: 'POST' })
  .validator(dokployKeysSchema)
  .handler(({ data, context }) =>
    startKeyTest(getDatabase(), getWebSettings(), { keys: data, actor: actorOf(context) }),
  );

export const testKeysOfDokploy = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => startKeyTest(getDatabase(), getWebSettings(), { keys: null, actor: actorOf(context) }));

export const removeKeysOfDokploy = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => removeKeys(getDatabase(), getWebSettings(), actorOf(context)));

export const fetchDokployOfMachine = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readDokployOfMachine(getDatabase(), data.machineId, getWebSettings()));

export const dokployOfMachineQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'dokploy'],
    queryFn: () => fetchDokployOfMachine({ data: { machineId } }),
  });

export const prepareForDokploy = createServerFn({ method: 'POST' })
  .validator(machineIdSchema)
  .handler(({ data, context }) =>
    startRegistration(getDatabase(), data.machineId, { actor: actorOf(context), settings: getWebSettings() }),
  );

export const fetchRecordSuggestions = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => suggestRecords(getDatabase()));

export const recordSuggestionsQuery = () =>
  queryOptions({ queryKey: ['domains', 'suggestions'], queryFn: () => fetchRecordSuggestions() });
