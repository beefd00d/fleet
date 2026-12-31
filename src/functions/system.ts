import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import type { z } from 'zod';
import { getDatabase } from '../server/database';
import { getWebSettings } from '../server/settings';
import { readSystemChanges, readSystemOverview, readSystemSection } from '../server/systemDetails/readSystemDetails';
import { searchSystemDetails } from '../server/systemDetails/searchSystemDetails';
import {
  machineIdSchema,
  readSystemChangesSchema,
  readSystemSectionSchema,
  searchSystemDetailsSchema,
} from '../shared';

const systemKey = ['system'];

export const fetchSystemOverview = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readSystemOverview(getDatabase(), data.machineId));

export const systemOverviewQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...systemKey, machineId, 'overview'],
    queryFn: () => fetchSystemOverview({ data: { machineId } }),
  });

export const fetchSystemSection = createServerFn({ method: 'GET' })
  .validator(readSystemSectionSchema)
  .handler(({ data }) => readSystemSection(getDatabase(), data, getWebSettings().FLEET_TIMEZONE));

export const systemSectionQuery = (input: z.infer<typeof readSystemSectionSchema>) =>
  queryOptions({
    queryKey: [...systemKey, input.machineId, 'section', input.section, input.day ?? 'now'],
    queryFn: () => fetchSystemSection({ data: input }),
  });

export const fetchSystemChanges = createServerFn({ method: 'GET' })
  .validator(readSystemChangesSchema)
  .handler(({ data }) => readSystemChanges(getDatabase(), data, getWebSettings().FLEET_TIMEZONE));

/** Without days, the last week. */
export const systemChangesQuery = (input: z.infer<typeof readSystemChangesSchema>) =>
  queryOptions({
    queryKey: [...systemKey, input.machineId, 'changes', input.from ?? '', input.to ?? ''],
    queryFn: () => fetchSystemChanges({ data: input }),
  });

export const fetchSystemSearch = createServerFn({ method: 'GET' })
  .validator(searchSystemDetailsSchema)
  .handler(({ data }) => searchSystemDetails(getDatabase(), data.text));

export const systemSearchQuery = (text: string) =>
  queryOptions({ queryKey: [...systemKey, 'search', text], queryFn: () => fetchSystemSearch({ data: { text } }) });
