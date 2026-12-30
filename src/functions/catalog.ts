import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { listRoles } from '../server/catalog/listRoles';
import { listSuggestions } from '../server/catalog/listSuggestions';
import { getDatabase } from '../server/database';
import { searchLocations } from '../server/locations/searchLocations';
import { noInputSchema } from '../shared';

const longestSearch = 60;

export const fetchRoles = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listRoles(getDatabase()));

export const fetchSuggestions = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listSuggestions(getDatabase()));

/** All places, also those that `listLocations` leaves out because they are not common. */
export const findLocations = createServerFn({ method: 'GET' })
  .validator(z.strictObject({ text: z.string().trim().min(1).max(longestSearch) }))
  .handler(({ data }) => searchLocations(getDatabase(), data.text));

export const rolesQuery = () => queryOptions({ queryKey: ['roles'], queryFn: () => fetchRoles() });

export const suggestionsQuery = () => queryOptions({ queryKey: ['suggestions'], queryFn: () => fetchSuggestions() });

export const locationSearchQuery = (text: string) =>
  queryOptions({
    queryKey: ['locations', 'search', text],
    queryFn: () => findLocations({ data: { text } }),
    enabled: text.trim() !== '',
  });
