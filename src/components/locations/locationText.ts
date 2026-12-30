import type { LocationChoice } from '../../server/locations/searchLocations';

export const locationText = ({ city, region, country, code }: LocationChoice) =>
  `${[city, region, country].filter(Boolean).join(', ')} (${code})`;
