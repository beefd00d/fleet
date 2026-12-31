import type { TrafficCountingMethod } from '../../shared';

/** As providers count, and not 1024 four times. */
const bytesPerTerabyte = 1e12;

interface Traffic {
  bytesIn: number;
  bytesOut: number;
}

/** What counts against the allowance. In and out together while the method is unknown, because that is the strictest one. */
export function countTraffic({ bytesIn, bytesOut }: Traffic, method: TrafficCountingMethod): number {
  if (method === 'out_only') return bytesOut;
  return method === 'larger_of_in_or_out' ? Math.max(bytesIn, bytesOut) : bytesIn + bytesOut;
}

export const toTerabytes = (bytes: number) => bytes / bytesPerTerabyte;
