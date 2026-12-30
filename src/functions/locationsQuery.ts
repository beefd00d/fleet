import { queryOptions } from '@tanstack/react-query';
import { listLocations } from './namingContract';

export const locationsQuery = () => queryOptions({ queryKey: ['locations', 'short'], queryFn: () => listLocations() });
