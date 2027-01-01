import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { getDatabase } from '../server/database';
import { saveFormChange } from '../server/savedSettings';
import { listReservedNames, saveReservedNames } from '../server/setup/reservedNames';
import { actorOf } from '../server/signIn/actorOf';
import { getTimezone, saveTimezone } from '../server/timezone';
import { readWorkLimits, saveWorkLimits } from '../server/workLimits';
import {
  formatReservedNames,
  formChangeSchema,
  noInputSchema,
  saveReservedNamesSchema,
  timezoneSchema,
  workLimitsSchema,
} from '../shared';

const fetchGeneralSettings = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => ({
    timezone: getTimezone(),
    limits: readWorkLimits(getDatabase()),
    reservedNames: formatReservedNames(listReservedNames(getDatabase())),
  }));

export const generalSettingsQuery = () =>
  queryOptions({ queryKey: ['generalSettings'], queryFn: () => fetchGeneralSettings() });

/** Without what was seen before: it only changes how times are shown, so the last choice counts. */
export const changeTimezone = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ timezone: timezoneSchema }))
  .handler(({ data, context }) => saveTimezone(getDatabase(), data.timezone, actorOf(context)));

export const changeWorkLimits = createServerFn({ method: 'POST' })
  .validator(formChangeSchema(workLimitsSchema))
  .handler(({ data, context }) =>
    saveFormChange(data, readWorkLimits(getDatabase()), (limits) => {
      saveWorkLimits(getDatabase(), limits, actorOf(context));
      return { ok: true };
    }),
  );

export const replaceReservedNames = createServerFn({ method: 'POST' })
  .validator(saveReservedNamesSchema)
  .handler(({ data, context }) => saveReservedNames(getDatabase(), data, actorOf(context)));
