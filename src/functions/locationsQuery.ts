import { queryOptions } from '@tanstack/react-query';
import { listLocations } from './locations';

export const locationsQuery = () => queryOptions({ queryKey: ['locations', 'short'], queryFn: () => listLocations() });
