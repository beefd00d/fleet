import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { changeSkipped, readGettingStarted } from '../server/setup/gettingStarted';
import { gettingStartedItemSchema, noInputSchema } from '../shared';

const fetchGettingStarted = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readGettingStarted(getDatabase(), getWebSettings()));

export const gettingStartedQuery = () =>
  queryOptions({ queryKey: ['gettingStarted'], queryFn: () => fetchGettingStarted() });

export const skipItem = createServerFn({ method: 'POST' })
  .validator(gettingStartedItemSchema)
  .handler(({ data }) => changeSkipped(getDatabase(), data.key, true));

export const unskipItem = createServerFn({ method: 'POST' })
  .validator(gettingStartedItemSchema)
  .handler(({ data }) => changeSkipped(getDatabase(), data.key, false));
