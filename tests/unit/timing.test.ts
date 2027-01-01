import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findDueRun, findLongestPause, findNextRun, isInWindow, spreadOf } from '../../src/server/schedules/timing';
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
  // Not that of Fleet, which is America/Chicago here. Nothing may follow it.
  vi.stubEnv('TZ', 'Asia/Tokyo');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('when the clocks change', () => {
  it('runs a time that is left out in spring once, a little later', () => {
    // On 14 March 2027 it is 03:00 right after 01:59.
    expect(listRuns(cron('30 2 * * *'), '2027-03-13T12:00:00Z', 3)).toEqual([
      '2027-03-14T08:00',
      '2027-03-15T07:30',
      '2027-03-16T07:30',
    ]);
  });

  it('runs a time that comes twice in autumn once', () => {
    // On 1 November 2026 it is 01:00 again right after 01:59.
    expect(listRuns(cron('30 1 * * *'), '2026-10-31T12:00:00Z', 3)).toEqual([
      '2026-11-01T06:30',
      '2026-11-02T07:30',
      '2026-11-03T07:30',
    ]);
  });

  it.each([
    ['spring', '2027-03-13T12:00:00Z', ['2027-03-14T08:30', '2027-03-15T08:00']],
    ['autumn', '2026-10-31T12:00:00Z', ['2026-11-01T09:00', '2026-11-02T09:00']],
  ])('keeps the machine in its window in %s, once each day', (_, after, expected) => {
    // From 02:00 to 04:00, in the middle. In spring the window has only one hour.
    expect(listRuns(cron('0 2 * * *', [120, 240]), after, 2, 0.5)).toEqual(expected);
  });

  it('does not stretch a window that the clocks have skipped', () => {
    const window = cron('0 2 * * *', [120, 150]);
    expect(isInWindow(window, new Date('2027-03-14T08:20:00Z'), 0)).toBe(true);
    expect(isInWindow(window, new Date('2027-03-14T08:40:00Z'), 0)).toBe(false);
  });

  it('places a run of the next day in the window of that day, which can be shorter', () => {
    // The window ends at 11:04 UTC on the day when the clocks change.
    expect(listRuns(every(86_400, [92, 364]), '2027-03-13T09:55:00Z', 1, 0.907)[0]).toMatch(/^2027-03-14T10:/);
  });

  it('keeps an interval', () => {
    expect(listRuns(every(6 * 3600), '2027-03-14T00:00:00Z', 3)).toEqual([
      '2027-03-14T06:00',
      '2027-03-14T12:00',
      '2027-03-14T18:00',
    ]);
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
    // From 23:00 to 01:00 in winter, which is 05:00 to 07:00 in UTC.
    const timing = every(24 * 3600, [23 * 60, 60]);
    for (const spread of [0, 0.4, 0.999]) {
      const run = findNextRun(timing, new Date('2026-12-01T12:00:00Z'), spread)?.getTime() ?? 0;
      const sinceStart = (run - Date.parse('2026-12-01T05:00:00Z')) % day;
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
    expect(isDue('2026-12-06T03:29:59-06:00')).toBe(false);
    expect(isDue('2026-12-06T03:30:00-06:00')).toBe(true);
    expect(isDue('2026-12-06T04:59:59-06:00')).toBe(true);
    expect(isDue('2026-12-06T05:00:00-06:00')).toBe(false);
    expect(isDue('2026-12-07T04:00:00-06:00')).toBe(false);
    expect(isDue('2026-12-09T04:00:00-06:00')).toBe(false);
  });

  it('runs once in it', () => {
    expect(isDue('2026-12-06T04:30:00-06:00', '2026-12-06T03:30:01-06:00')).toBe(false);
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
    ['*/30 8-17 * * *', '2026-12-01T18:30:00-06:00', 14.5],
    ['0 * * * 1-5', '2026-12-05T12:00:00-06:00', 49],
    ['*/15 2-5 * * *', '2026-12-01T12:00:00-06:00', 20.25],
  ])('sees the pause of %s also when it is not next', (expression, now, hours) => {
    expect(findLongestPause(cron(expression), new Date(now))).toBe(hours * 3600);
  });

  it('makes a cron expression from a plain choice', () => {
    expect(toCronExpression({ every: 'day' }, 8 * 60)).toBe('0 8 * * *');
    expect(toCronExpression({ every: 'week', weekday: 0 }, 185)).toBe('5 3 * * 0');
    expect(toCronExpression({ every: 'month', day: 1 }, 120)).toBe('0 2 1 * *');
  });

  it('has a first schedule for each task that the database accepts', () => {
    for (const { first, minimumSeconds } of Object.values(taskDefinitions)) {
      expect(first.intervalSeconds === null).toBe(first.cronExpression !== null);
      expect(first.windowStart === null).toBe(first.windowEnd === null);
      expect(first.intervalSeconds ?? minimumSeconds).toBeGreaterThanOrEqual(minimumSeconds);
    }
  });
});
