import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findDueRun,
  findLongestPause,
  findNextRun,
  isInWindow,
  listNextRuns,
  spreadOf,
} from '../../src/server/schedules/timing';
import { oldestAcceptable, taskDefinitions, toCronExpression, type Timing } from '../../src/shared';

const minutes = 60_000;
const day = 24 * 60 * minutes;
const cron = (cronExpression: string, window: [number, number] | null = null): Timing => ({
  cronExpression,
  intervalSeconds: null,
  windowStart: window?.[0] ?? null,
  windowEnd: window?.[1] ?? null,
});
const every = (intervalSeconds: number, window: [number, number] | null = null): Timing => ({
  ...cron('', window),
  cronExpression: null,
  intervalSeconds,
});

function listRuns(timing: Timing, after: string, count: number, spread: number | null = null) {
  const runs: string[] = [];
  let last = new Date(after);
  while (runs.length < count) {
    const next = findNextRun(timing, last, spread);
    if (!next) break;
    runs.push(next.toISOString().slice(0, 16));
    // As a real run, which starts a moment later.
    last = new Date(next.getTime() + 2000);
  }
  return runs;
}

beforeEach(() => {
  // Nothing may follow it, and nothing the timezone of Fleet, which is America/Chicago here.
  vi.stubEnv('TZ', 'Asia/Tokyo');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a schedule in UTC', () => {
  it('comes at the same moment of each day, also where and when clocks change', () => {
    expect(listRuns(cron('30 2 * * *'), '2027-03-13T12:00:00Z', 3)).toEqual([
      '2027-03-14T02:30',
      '2027-03-15T02:30',
      '2027-03-16T02:30',
    ]);
    expect(listRuns(cron('0 2 * * *', [120, 240]), '2026-10-31T12:00:00Z', 2, 0.5)).toEqual([
      '2026-11-01T03:00',
      '2026-11-02T03:00',
    ]);
  });

  it('comes on the last day of each month', () => {
    expect(listRuns(cron('0 17 L * *', [1020, 1200]), '2027-01-31T20:00:00Z', 3, 0)).toEqual([
      '2027-02-28T17:00',
      '2027-03-31T17:00',
      '2027-04-30T17:00',
    ]);
  });

  const spreads = Array.from({ length: 19 }, (_, index) => (index + 1) / 20);
  it.each([
    { days: 1, window: [120, 300] },
    { days: 1, window: [1320, 120] },
    { days: 1, window: [360, 1320] },
    { days: 1, window: [0, 0] },
    { days: 7, window: [360, 1320] },
    { days: 2, window: [120, 300] },
  ])(
    'runs once each $days days in a window of $window, also after a late start',
    ({ days, window: [from = 0, to = 0] }) => {
      const timing = every(days * 86_400, [from, to]);
      const length = (to - from + 1440) % 1440 || 1440;
      for (const spread of spreads) {
        const own = findNextRun(timing, new Date('2027-03-10T12:00:00Z'), spread)?.getTime() ?? 0;
        const opened = Math.floor((own - from * minutes) / day) * day + from * minutes;
        for (const start of [own, (own + opened + length * minutes) / 2]) {
          const starts = [start];
          while (starts.length < 6)
            starts.push(findNextRun(timing, new Date(starts.at(-1) ?? 0), spread)?.getTime() ?? 0);
          const windows = starts.map((moment) => Math.floor((moment - from * minutes) / day));
          const steps = windows.slice(1).map((window, index) => window - (windows[index] ?? 0));
          expect({ spread, steps }).toEqual({ spread, steps: Array<number>(5).fill(days) });
          for (const moment of starts) expect(isInWindow(timing, new Date(moment), spread)).toBe(true);
        }
      }
    },
  );

  it.each([1, 2, 7])('shows when a run each %i days that missed its window starts', (days) => {
    const timing = every(days * 86_400, [120, 300]);
    for (const spread of spreads) {
      const after = findNextRun(timing, new Date('2027-03-10T12:00:00Z'), spread) ?? new Date(0);
      const missed = findNextRun(timing, after, spread) ?? after;
      const now = new Date(+missed + 8 * 60 * minutes);
      const [first = now, second] = listNextRuns(timing, { after, now, spread }, 2);
      expect(findDueRun(timing, after, first, spread)).toEqual(missed);
      expect(findDueRun(timing, after, new Date(+first - 1000), spread)).toBeNull();
      expect(second).toEqual(findNextRun(timing, first, spread));
    }
  });
});

describe('the spread over machines', () => {
  it('is always the same for a machine and differs between machines', () => {
    const spreads = Array.from({ length: 200 }, (_, index) => spreadOf('full_check', `machine ${index}`));
    expect(spreadOf('full_check', 'machine 7')).toBe(spreads[7]);
    expect(new Set(spreads).size).toBe(200);
    expect(Math.min(...spreads)).toBeLessThan(0.05);
    expect(Math.max(...spreads)).toBeGreaterThan(0.95);
  });

  it('gives a machine its own times, also after it was asked in between or waited', () => {
    const timing = every(6 * 3600);
    const [first] = listRuns(timing, '2026-12-01T00:00:00Z', 1, 0.25);
    expect(first).toBe('2026-12-01T01:30');
    expect(listRuns(timing, '2026-12-01T01:50:00Z', 1, 0.25)).toEqual(['2026-12-01T07:30']);
    expect(listRuns(timing, '2026-12-01T04:00:00Z', 1, 0.25)).toEqual(['2026-12-01T07:30']);
  });

  it('stays inside a window over midnight', () => {
    const timing = every(24 * 3600, [23 * 60, 60]);
    for (const spread of [0, 0.4, 0.999]) {
      const run = findNextRun(timing, new Date('2026-12-01T12:00:00Z'), spread)?.getTime() ?? 0;
      const sinceStart = (run - Date.parse('2026-12-01T23:00:00Z')) % day;
      expect(sinceStart).toBeGreaterThanOrEqual(0);
      expect(sinceStart).toBeLessThan(120 * minutes);
    }
  });
});

describe('a window on Sundays', () => {
  // 6 December 2026 is a Sunday. The own time of the machine is 03:30.
  const sundays = cron('0 3 * * 0', [180, 300]);
  const isDue = (now: string, after = '2026-11-01T12:00:00Z') =>
    findDueRun(sundays, new Date(after), new Date(now), 0.25) !== null;

  it('is open only then, however long nothing ran', () => {
    expect(isDue('2026-12-06T03:29:59Z')).toBe(false);
    expect(isDue('2026-12-06T03:30:00Z')).toBe(true);
    expect(isDue('2026-12-06T04:59:59Z')).toBe(true);
    expect(isDue('2026-12-06T05:00:00Z')).toBe(false);
    expect(isDue('2026-12-07T04:00:00Z')).toBe(false);
    expect(isDue('2026-12-09T04:00:00Z')).toBe(false);
  });

  it('runs once in it', () => {
    expect(isDue('2026-12-06T04:30:00Z', '2026-12-06T03:30:01Z')).toBe(false);
  });
});

describe('what counts as old', () => {
  it('follows the schedule', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    expect(oldestAcceptable(30)).toBe(5 * minutes);
    expect(oldestAcceptable(300)).toBe(15 * minutes);
    expect(findLongestPause(every(3600), now)).toBe(3600);
    expect(findLongestPause(every(3600, [120, 240]), now)).toBe(25 * 3600);
    expect(findLongestPause(cron('0 3 1 * *'), now)).toBeGreaterThanOrEqual(31 * 86_400);
    expect(findLongestPause(cron('0 3 * * 1,2'), now)).toBeGreaterThanOrEqual(6 * 86_400);
  });

  it.each([
    ['*/30 8-17 * * *', '2026-12-01T18:30:00Z', 14.5],
    ['0 * * * 1-5', '2026-12-05T12:00:00Z', 49],
    ['*/15 2-5 * * *', '2026-12-01T12:00:00Z', 20.25],
  ])('sees the pause of %s also when it is not next', (expression, now, hours) => {
    expect(findLongestPause(cron(expression), new Date(now))).toBe(hours * 3600);
  });

  it('makes a cron expression from a plain choice', () => {
    expect(toCronExpression({ every: 'day' }, 8 * 60)).toBe('0 8 * * *');
    expect(toCronExpression({ every: 'week', weekday: 0 }, 185)).toBe('5 3 * * 0');
    expect(toCronExpression({ every: 'month', day: 1 }, 120)).toBe('0 2 1 * *');
    expect(toCronExpression({ every: 'month', day: 'last' }, 120)).toBe('0 2 L * *');
  });

  it('has a first schedule for each task that the database accepts', () => {
    for (const { first, minimumSeconds } of Object.values(taskDefinitions)) {
      expect(first.intervalSeconds === null).toBe(first.cronExpression !== null);
      expect(first.windowStart === null).toBe(first.windowEnd === null);
      expect(first.intervalSeconds ?? minimumSeconds).toBeGreaterThanOrEqual(minimumSeconds);
    }
  });
});
