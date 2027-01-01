import type { DurationBuckets, Spread } from '../../shared';
import { rankOf } from './spread';

/**
 * Each bucket ends 19% above where it begins, and its middle stands for all in it. So a median or 95% from them is at most 9% away
 * from the one that was measured, for any duration.
 */
const bucketsPerDoubling = 4;

/** The first one has all up to a millisecond. */
export const bucketOf = (duration: number) => Math.floor(Math.log2(Math.max(1, duration)) * bucketsPerDoubling);

const middleOf = (bucket: number) => 2 ** ((bucket + 0.5) / bucketsPerDoubling);

export function addBuckets(...parts: readonly DurationBuckets[]): DurationBuckets {
  const sum: DurationBuckets = {};
  for (const part of parts) for (const [bucket, runs] of Object.entries(part)) sum[bucket] = (sum[bucket] ?? 0) + runs;
  return sum;
}

/** As `describeSpread`, but approximate. Only `slowest` was measured. Null without runs. */
export function describeBuckets(buckets: DurationBuckets, slowest: number): Spread | null {
  const sorted = Object.entries(buckets)
    .map(([bucket, runs]) => ({ bucket: Number(bucket), runs }))
    .toSorted((first, second) => first.bucket - second.bucket);
  const total = sorted.reduce((sum, { runs }) => sum + runs, 0);
  if (total === 0) return null;
  const percentileOf = (percent: number) => {
    let left = rankOf(total, percent);
    const found = sorted.find(({ runs }) => (left -= runs) <= 0);
    return Math.min(slowest, Math.round(middleOf(found?.bucket ?? 0)));
  };
  return { median: percentileOf(50), percentile95: percentileOf(95), slowest };
}
