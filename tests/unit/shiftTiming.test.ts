import { describe, expect, it } from 'vitest';
import {
  findDayProblem,
  isNewSchedule,
  readDraft,
  readTiming,
  type ScheduleDraft,
} from '../../src/components/schedules/scheduleDraft';
import { offsetMinutesAt } from '../../src/server/systemDetails/dayBounds';
import { describeInUtc, describeShown, shiftTimeOfDay, shiftTiming, type Timing } from '../../src/shared';

const cron = (cronExpression: string, window: [number, number] | null = null): Timing => ({
  intervalSeconds: null,
  cronExpression,
  windowStart: window?.[0] ?? null,
  windowEnd: window?.[1] ?? null,
});
const winter = new Date('2027-01-15T12:00:00Z');
const summer = new Date('2027-07-15T12:00:00Z');
const at = (hour: number, minute = 0) => hour * 60 + minute;

describe.each([
  // Each is entered in this timezone, in this season, and saved like that.
  ['America/Chicago', winter, cron('0 22 * * 1'), cron('0 4 * * 2'), 'Weekly, on Monday, at 22:00'],
  ['America/Chicago', summer, cron('0 22 * * 1'), cron('0 3 * * 2'), 'Weekly, on Monday, at 22:00'],
  ['America/Chicago', winter, cron('0 22 * * 6'), cron('0 4 * * 0'), 'Weekly, on Saturday, at 22:00'],
  ['America/Chicago', winter, cron('30 2 * * *'), cron('30 8 * * *'), 'Daily, at 02:30'],
  ['America/Chicago', summer, cron('30 2 * * *'), cron('30 7 * * *'), 'Daily, at 02:30'],
  ['America/Chicago', winter, cron('0 20 27 * *'), cron('0 2 28 * *'), 'Monthly, on the 27th, at 20:00'],
  ['America/Chicago', winter, cron('0 20 L * *'), cron('0 2 1 * *'), 'Monthly, on the last day, at 20:00'],
  [
    'America/Chicago',
    winter,
    cron('0 22 * * 0', [at(22), at(1)]),
    cron('0 4 * * 1', [at(4), at(7)]),
    'Weekly, on Sunday, between 22:00 and 01:00',
  ],
  [
    'America/Chicago',
    winter,
    cron('0 17 * * 5', [at(17), at(20)]),
    cron('0 23 * * 5', [at(23), at(2)]),
    'Weekly, on Friday, between 17:00 and 20:00',
  ],
  [
    'Asia/Tokyo',
    winter,
    cron('0 2 1 * *', [at(2), at(5)]),
    cron('0 17 L * *', [at(17), at(20)]),
    'Monthly, on the 1st, between 02:00 and 05:00',
  ],
  ['Asia/Tokyo', summer, cron('0 3 * * 0'), cron('0 18 * * 6'), 'Weekly, on Sunday, at 03:00'],
  ['Asia/Kathmandu', winter, cron('15 5 * * *'), cron('30 23 * * *'), 'Daily, at 05:15'],
  ['Pacific/Kiritimati', winter, cron('0 13 1 * *'), cron('0 23 L * *'), 'Monthly, on the 1st, at 13:00'],
  ['UTC', winter, cron('0 22 * * 1'), cron('0 22 * * 1'), 'Weekly, on Monday, at 22:00'],
] as const)('in %s, a schedule', (timezone, moment, entered, saved, text) => {
  const offsetMinutes = offsetMinutesAt(moment, timezone);

  it(`such as "${text}" is saved in UTC and shown back (${moment.toISOString().slice(0, 7)})`, () => {
    expect(shiftTiming(entered, -offsetMinutes)).toEqual(saved);
    expect(shiftTiming(saved, offsetMinutes)).toEqual(entered);
    expect(describeShown(saved, offsetMinutes)).toBe(text);
  });

  it(`such as "${text}" fills the form and is nothing new (${moment.toISOString().slice(0, 7)})`, () => {
    const seen = { machineId: null, enabled: true, timing: saved, offsetMinutes, isKeptByMachine: false, usual: null };
    const draft = readDraft(seen);
    expect(readTiming(draft)).toEqual(saved);
    expect(findDayProblem(draft)).toBeNull();
    expect(isNewSchedule(seen, draft)).toBe(false);
  });
});

describe('what has no form in the other timezone', () => {
  const chicago = -360;
  const tokyo = 540;
  const draftOf = (offsetMinutes: number, values: Partial<ScheduleDraft>): ScheduleDraft => ({
    ...readDraft({ enabled: true, timing: cron('0 12 * * *'), offsetMinutes }),
    ...values,
  });

  it.each([
    ['the 28th, which is the 29th in UTC', draftOf(chicago, { repeat: 'month', dayOfMonth: 28, from: '22:00' })],
    [
      'the last day, which is the one before in UTC',
      draftOf(tokyo, { repeat: 'month', dayOfMonth: 'last', from: '02:00' }),
    ],
  ])('cannot be entered: %s', (_, draft) => {
    expect(readTiming(draft)).toBeNull();
    expect(findDayProblem(draft)).toContain('Choose another day or another time');
    expect(findDayProblem({ ...draft, from: '12:00' })).toBeNull();
    expect(findDayProblem({ ...draft, from: '' })).toBeNull();
    expect(findDayProblem({ ...draft, enabled: false })).toBeNull();
  });

  it('is shown in UTC, says so, and is not changed by the form', () => {
    const timing = cron('0 20 28 * *', [at(20), at(22)]);
    expect(describeShown(timing, tokyo)).toBe('Monthly, on the 28th, between 20:00 and 22:00 (UTC)');
    const draft = readDraft({ enabled: true, timing, offsetMinutes: tokyo });
    expect(draft).toMatchObject({ offsetMinutes: 0, dayOfMonth: 28, from: '20:00', until: '22:00' });
    expect(readTiming(draft)).toEqual(timing);
  });

  it('is a cron expression, which is always in UTC', () => {
    const timing = cron('30 2 * * 1-5');
    expect(describeShown(timing, chicago)).toBe('Cron expression 30 2 * * 1-5 (UTC)');
    expect(describeInUtc(timing)).toBe('Cron expression 30 2 * * 1-5 (UTC)');
    const draft = readDraft({ enabled: true, timing, offsetMinutes: chicago });
    expect(readTiming(draft)).toEqual(timing);
    // Another choice in the same form is in the timezone of the owner again.
    expect(readTiming({ ...draft, repeat: 'day', from: '02:30' })).toEqual(cron('30 8 * * *'));
  });
});

it('moves only the window of an interval, and nothing of one without', () => {
  const timing = { ...cron('', [at(22), at(1)]), cronExpression: null, intervalSeconds: 86_400 };
  expect(shiftTiming(timing, -180)).toEqual({ ...timing, windowStart: at(19), windowEnd: at(22) });
  const plain = { ...timing, windowStart: null, windowEnd: null };
  expect(shiftTiming(plain, -360)).toEqual(plain);
  expect(describeInUtc(plain)).toBe('Daily');
});

it('moves a time of day over midnight', () => {
  expect(shiftTimeOfDay('03:40', -345)).toBe('21:55');
  expect(shiftTimeOfDay('21:55', 345)).toBe('03:40');
});
