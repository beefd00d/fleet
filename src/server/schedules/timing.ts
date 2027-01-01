import { createHash } from 'node:crypto';
import { Cron } from 'croner';
import type { Timing } from '../../shared';

const millisecondsPerSecond = 1000;
const millisecondsPerMinute = 60_000;
const minutesPerHour = 60;
const minutesPerDay = 24 * minutesPerHour;
const millisecondsPerDay = minutesPerDay * millisecondsPerMinute;
/** Long enough for a schedule that runs often on some days of the week and not at all on others. */
const comparedMilliseconds = 8 * millisecondsPerDay;
const fewestRunsCompared = 13;
const mostRunsCompared = 2500;

/** Every schedule is in UTC, whatever the timezone of the process is. The one that the owner chose only changes what the pages show. */
const cronOf = (expression: string) => new Cron(expression, { timezone: 'UTC' });

const add = (moment: Date, milliseconds: number) => new Date(moment.getTime() + milliseconds);

/**
 * From 0 to 1, always the same for a machine and a task. Machines that share a schedule start at different times that way, and each
 * keeps its own time.
 */
export const spreadOf = (taskKey: string, machineId: string): number =>
  createHash('sha256').update(`${taskKey} ${machineId}`).digest().readUInt32BE() / 2 ** 32;

/**
 * When a task runs next after this moment, or null for never. `spread` moves it within the interval or the window, for a task that runs once for
 * each machine. A cron expression without a window is exact.
 */
export function findNextRun(timing: Timing, after: Date, spread: number | null): Date | null {
  const next = findNextStart(timing, after, spread);
  if (!next || timing.windowStart === null) return next;
  const interval = (timing.intervalSeconds ?? 0) * millisecondsPerSecond;
  if (interval === 0 || !isInWindow(timing, after, spread)) return placeInWindow(timing, next, spread ?? 0);
  // After a run in the window the grid cannot say on which day the next one is: its moment can be in the same window again.
  const isWholeDays = interval % millisecondsPerDay === 0;
  const earliest = add(after, isWholeDays ? interval - findMargin(timing) : interval / 2);
  return placeInWindow(timing, isWholeDays || earliest > next ? earliest : next, spread ?? 0);
}

/** How much earlier than after whole days a run in the window may come. Less for a long window, or it would come in the same one again. */
const findMargin = (timing: Timing) =>
  Math.min(millisecondsPerDay / 2, millisecondsPerDay - findWindowMinutes(timing) * millisecondsPerMinute);

/** A window that ends when it starts is open all day. */
const findWindowMinutes = ({ windowStart, windowEnd }: Timing) =>
  ((windowEnd ?? 0) - (windowStart ?? 0) + minutesPerDay) % minutesPerDay || minutesPerDay;

function findNextStart({ cronExpression, intervalSeconds }: Timing, after: Date, spread: number | null): Date | null {
  if (cronExpression) return cronOf(cronExpression).nextRun(after);
  const interval = (intervalSeconds ?? 0) * millisecondsPerSecond;
  if (spread === null) return add(after, interval);
  // On a grid, so that the machines stay apart also after they all waited for Fleet.
  // Whole, because a date has no parts of a millisecond, and the run after a run would be the same one again.
  const offset = Math.round(spread * interval);
  return new Date((Math.floor((after.getTime() - offset) / interval) + 1) * interval + offset);
}

/** The window that began last at this moment. Null for a schedule without one. */
function findWindow(timing: Timing, moment: Date): { start: Date; end: Date; next: Date } | null {
  if (timing.windowStart === null) return null;
  const opening = timing.windowStart * millisecondsPerMinute;
  const start = new Date(Math.floor((moment.getTime() - opening) / millisecondsPerDay) * millisecondsPerDay + opening);
  const end = add(start, findWindowMinutes(timing) * millisecondsPerMinute);
  return { start, end, next: add(start, millisecondsPerDay) };
}

/** The first moment from this one on that is in the window and not before the machine's own time in it. */
function placeInWindow(timing: Timing, moment: Date, spread: number): Date {
  const window = findWindow(timing, moment);
  if (!window) return moment;
  const { start, end, next } = window;
  const own = spread * (end.getTime() - start.getTime());
  return moment >= end ? add(next, own) : new Date(Math.max(moment.getTime(), start.getTime() + own));
}

/** Whether the machine's own time in the window has come and the window is still open. */
export const isInWindow = (timing: Timing, now: Date, spread: number | null): boolean =>
  placeInWindow(timing, now, spread ?? 0) <= now;

/**
 * When a run that should have started by now was due, or null. One that was missed waits for the next window, and for one of the right day:
 * a restart that was planned for Sunday must not come on Monday because Fleet was off.
 */
export function findDueRun(timing: Timing, after: Date, now: Date, spread: number | null): Date | null {
  if (!timing.cronExpression || timing.windowStart === null) {
    const dueAt = findNextRun(timing, after, spread);
    return dueAt && dueAt <= now && isInWindow(timing, now, spread) ? dueAt : null;
  }
  // The runs before the given moment, which must count itself.
  const [last] = cronOf(timing.cronExpression).previousRuns(1, add(now, millisecondsPerSecond));
  if (!last || last <= after) return null;
  const dueAt = placeInWindow(timing, last, spread ?? 0);
  const window = findWindow(timing, dueAt);
  return window && dueAt <= now && now < window.end ? dueAt : null;
}

/** When the window that is open now ends, or null when none is. Only one of the right day counts, also when it goes over midnight. */
export function findOpenWindowEnd(timing: Timing, now: Date): Date | null {
  let opened = now;
  if (timing.cronExpression) {
    const [last] = cronOf(timing.cronExpression).previousRuns(1, add(now, millisecondsPerSecond));
    if (!last) return null;
    opened = placeInWindow(timing, last, 0);
  }
  const window = findWindow(timing, opened);
  return window && window.start <= now && opened <= now && now < window.end ? window.end : null;
}

/** The longest time between two runs in seconds, or null when it never runs again. */
export function findLongestPause(timing: Timing, now: Date): number | null {
  const { cronExpression, intervalSeconds, windowStart } = timing;
  if (!cronExpression) {
    // The window comes once a day, so a run can wait for the next one.
    return (intervalSeconds ?? 0) + (windowStart === null ? 0 : millisecondsPerDay / millisecondsPerSecond);
  }
  const cron = cronOf(cronExpression);
  const end = add(now, comparedMilliseconds);
  let longest = 0;
  let previous = cron.previousRuns(1, now)[0] ?? now;
  for (let count = 0; count < mostRunsCompared && (count < fewestRunsCompared || previous < end); count += 1) {
    const next = cron.nextRun(previous);
    if (!next) return count === 0 ? null : longest / millisecondsPerSecond;
    longest = Math.max(longest, next.getTime() - previous.getTime());
    previous = next;
  }
  return longest / millisecondsPerSecond;
}

/** The next times at which a task starts, the first one now when it is due. Fewer when it never runs again. */
export function listNextRuns(
  timing: Timing,
  { after, now, spread }: { after: Date; now: Date; spread: number | null },
  count: number,
): Date[] {
  const isDue = findDueRun(timing, after, now, spread) !== null;
  const runs = isDue ? [now] : [];
  let last = isDue ? now : add(now, -findLookBack(timing, spread));
  if (last < after) last = after;
  if (!isDue && !timing.cronExpression && timing.windowStart !== null) {
    const next = findNextRun(timing, after, spread) ?? now;
    // One that was missed waits for the next window.
    last = next > now ? next : placeInWindow(timing, now, spread ?? 0);
    runs.push(last);
  }
  while (runs.length < count) {
    const next = findNextRun(timing, last, spread);
    if (!next) break;
    if (next > now) runs.push(next);
    last = next;
  }
  return runs;
}

/** How far back the start of the next run can be: one in a window begins with the window, and an interval with the last run. */
function findLookBack({ windowStart, intervalSeconds }: Timing, spread: number | null): number {
  if (windowStart !== null) return millisecondsPerDay;
  return spread === null ? (intervalSeconds ?? 0) * millisecondsPerSecond : 0;
}

const cronFields = 5;

/**
 * The shortest time between two runs in seconds, as far as it must be known: it stops at the first one below `enough`. Null for an
 * expression that is wrong or never comes.
 */
export function findShortestPause({ cronExpression, intervalSeconds }: Timing, enough: number): number | null {
  if (cronExpression === null) return intervalSeconds;
  if (cronExpression.split(/\s+/).length !== cronFields) return null;
  let cron: Cron;
  try {
    cron = cronOf(cronExpression);
  } catch {
    return null;
  }
  let previous = cron.nextRun();
  if (!previous) return null;
  let shortest = Infinity;
  for (let count = 0; count < mostRunsCompared && shortest >= enough; count += 1) {
    const next = cron.nextRun(previous);
    if (!next) break;
    shortest = Math.min(shortest, (next.getTime() - previous.getTime()) / millisecondsPerSecond);
    previous = next;
  }
  return shortest;
}
