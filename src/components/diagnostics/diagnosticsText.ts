import type { Spread, WaitReason } from '../../shared';

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;
const kilobyte = 1000;

/** Two units at most: 350 ms, 3.4 s, 2 min 5 s, 3 h 4 min. */
export function formatDuration(milliseconds: number): string {
  // Rounded first, so that nothing is called 60 seconds.
  if (milliseconds < second) return `${Math.round(milliseconds)} ms`;
  if (Math.round(milliseconds / 100) * 100 < minute) return `${(milliseconds / second).toFixed(1)} s`;
  const pair = (large: number, small: number, largeName: string, smallName: string) => {
    const units = Math.round(milliseconds / small);
    const perLarge = large / small;
    const rest = units % perLarge;
    return `${Math.floor(units / perLarge)} ${largeName}${rest > 0 ? ` ${rest} ${smallName}` : ''}`;
  };
  if (milliseconds < hour - second / 2) return pair(minute, second, 'min', 's');
  if (milliseconds < day - minute / 2) return pair(hour, minute, 'h', 'min');
  return pair(day, hour, 'd', 'h');
}

export const formatOptional = (milliseconds: number | null | undefined) =>
  milliseconds === null || milliseconds === undefined ? '-' : formatDuration(milliseconds);

/** For the median and 95% of a poll: see `durationBuckets.ts`. */
export const approximately = (text: string) => `≈ ${text}`;

/** For a phone, where the three have no columns. */
export const describeSpread = (spread: Spread | null, isApproximate = false) =>
  spread
    ? `${isApproximate ? approximately('') : ''}${formatDuration(spread.median)}, 95% within ${isApproximate ? approximately('') : ''}${formatDuration(spread.percentile95)}, slowest ${formatDuration(spread.slowest)}`
    : '-';

export const formatSize = (bytes: number) => `${(bytes / kilobyte).toFixed(1)} kB`;

export const waitReasonLabels: Readonly<Record<WaitReason, string>> = {
  limit: 'Other machines were using all slots',
  job: 'A job was running on the machine',
  other_run: 'Another task was running on the machine, or the previous run had not finished',
  window: 'Outside its window',
  fleet: 'Fleet was stopped, updating, backing up or had a full disk',
};
