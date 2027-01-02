import type { Spread } from '../../shared';

/** Which of the sorted values, counted from 1, is the smallest that so many percent of them do not exceed. */
export const rankOf = (count: number, percent: number) => Math.max(1, Math.ceil((percent / 100) * count));

/** Each number that is shown was really measured. Null without values. */
export function describeSpread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const percentileOf = (percent: number) => sorted[rankOf(sorted.length, percent) - 1] ?? 0;
  return { median: percentileOf(50), percentile95: percentileOf(95), slowest: percentileOf(100) };
}
