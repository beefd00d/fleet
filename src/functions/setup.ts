import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { readSetup, readSetupProgress, skipSetupItem } from '../server/setup/readSetup';
import { registerCentralMachine } from '../server/setup/registerCentralMachine';
import { saveReservedNames } from '../server/setup/reservedNames';
import { actorOf } from '../server/signIn/actorOf';
import { noInputSchema, registerCentralMachineSchema, saveReservedNamesSchema, skipSetupItemSchema } from '../shared';

export const fetchSetup = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readSetup(getDatabase(), getWebSettings()));

export const fetchSetupProgress = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readSetupProgress(getDatabase(), getWebSettings()));

export const setupKey = ['setup'];

export const setupQuery = () => queryOptions({ queryKey: [...setupKey, 'all'], queryFn: () => fetchSetup() });

export const setupProgressQuery = () =>
  queryOptions({ queryKey: [...setupKey, 'progress'], queryFn: () => fetchSetupProgress() });

export const registerThisMachine = createServerFn({ method: 'POST' })
  .validator(registerCentralMachineSchema)
  .handler(({ data, context }) => registerCentralMachine(getDatabase(), data, getWebSettings(), actorOf(context)));

export const replaceReservedNames = createServerFn({ method: 'POST' })
  .validator(saveReservedNamesSchema)
  .handler(({ data, context }) => {
    const result = saveReservedNames(getDatabase(), data, actorOf(context));
    // An empty list says that there are none, so the first-run setup does not ask again.
    if (result.ok && result.count === 0) skipSetupItem(getDatabase(), 'reserved_names');
    return result;
  });

export const skipItem = createServerFn({ method: 'POST' })
  .validator(skipSetupItemSchema)
  .handler(({ data }) => skipSetupItem(getDatabase(), data.item));
