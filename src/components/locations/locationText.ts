import type { LocationChoice } from '../../shared';

export const locationText = ({ city, region, country, code }: LocationChoice) =>
  `${[city, region, country].filter(Boolean).join(', ')} (${code})`;
