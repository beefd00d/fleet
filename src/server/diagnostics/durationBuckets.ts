import type { DurationBuckets, Spread } from '../../shared';
import { rankOf } from './spread';

/**
 * Each bucket ends 9% above where it begins, and its middle stands for all in it. So a median or 95% from them is about 4% away from the
 * one that was measured, and at most 9% with the rounding of a few milliseconds, for any duration. The saved ones depend on this number.
 */
const bucketsPerDoubling = 8;

/** The first one has all up to a millisecond. */
export const bucketOf = (duration: number) => Math.floor(Math.log2(Math.max(1, duration)) * bucketsPerDoubling);

/** Between the shortest and the longest whole number of milliseconds in it. */
function middleOf(bucket: number) {
  const shortest = Math.ceil(2 ** (bucket / bucketsPerDoubling));
  const longest = Math.ceil(2 ** ((bucket + 1) / bucketsPerDoubling)) - 1;
  return Math.round(Math.sqrt(shortest * longest));
}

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
    return Math.min(slowest, middleOf(found?.bucket ?? 0));
  };
  return { median: percentileOf(50), percentile95: percentileOf(95), slowest };
}
