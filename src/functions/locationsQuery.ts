import { queryOptions } from '@tanstack/react-query';
import { fetchHomeLocation, listLocations } from './locations';

export const locationsQuery = () => queryOptions({ queryKey: ['locations', 'short'], queryFn: () => listLocations() });

export const homeLocationQuery = () =>
  queryOptions({ queryKey: ['locations', 'home'], queryFn: () => fetchHomeLocation() });
