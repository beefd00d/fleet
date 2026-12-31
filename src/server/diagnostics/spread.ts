import type { Spread } from '../../shared';

/** The smallest of the values that so many percent of them do not exceed. So each number that is shown was really measured. */
const percentileOf = (sorted: readonly number[], percent: number) =>
  sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)] ?? 0;

/** Null without values. */
export function describeSpread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = Float64Array.from(values).sort();
  const list = sorted as unknown as readonly number[];
  return { median: percentileOf(list, 50), percentile95: percentileOf(list, 95), slowest: percentileOf(list, 100) };
}
