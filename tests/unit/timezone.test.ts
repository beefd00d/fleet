import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, job, schedule, scheduleRun, setting, sshAccess } from '../../src/server/database/schema';
import { formatMoment } from '../../src/server/formatMoment';
import { saveFormChange } from '../../src/server/savedSettings';
import { saveSchedule } from '../../src/server/schedules/changeSchedules';
import { listSchedules, previewSchedule } from '../../src/server/schedules/listSchedules';
import { addMissingSchedules, findDueTasks } from '../../src/server/schedules/schedules';
import { findDueRun, findNextRun } from '../../src/server/schedules/timing';
import { followSavedTimezone, getTimezone, saveTimezone } from '../../src/server/timezone';
import { findPeriod } from '../../src/server/traffic/findPeriod';
import {
  applyTimezone,
  findUnappliedReason,
  saveAppliedUpdates,
} from '../../src/server/updatesOfMachines/automaticUpdates';
import {
  formChangeSchema,
  listTimezones,
  timezoneSchema,
  toCurrentTimezone,
  type TaskKey,
  type Timing,
} from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const installed = 'America/New_York';
const cron = (cronExpression: string, window: [number, number] | null = null): Timing => ({
  intervalSeconds: null,
  cronExpression,
  windowStart: window?.[0] ?? null,
  windowEnd: window?.[1] ?? null,
});

let database: Database;
const setTime = (moment: string | number) => vi.useFakeTimers({ now: new Date(moment), toFake: ['Date'] });
const choose = (timezone: string) => {
  expect(saveTimezone(database, timezone, actor)).toEqual({ ok: true });
  expect(getTimezone()).toBe(timezone);
};

beforeEach(async () => {
  // Read once in a process, as the environment cannot change while it runs.
  vi.stubEnv('FLEET_TIMEZONE', installed);
  database = await createDatabase();
  followSavedTimezone(database);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('the timezone of Fleet', () => {
  it('is the one of the installation until the owner saves another, which counts at once', () => {
    const moment = new Date('2027-01-15T12:00:00Z');
    expect(getTimezone()).toBe(installed);
    expect(formatMoment(moment)).toContain('7:00');
    choose('Europe/Berlin');
    expect(formatMoment(moment)).toContain('1:00');
    expect(database.select().from(event).all()).toMatchObject([
      { type: 'timezone_changed', message: `Timezone: from ${installed} to Europe/Berlin`, actor },
    ]);
  });

  it('is the one of the installation again when what is saved cannot be read', () => {
    choose('Europe/Berlin');
    database.update(setting).set({ value: 'Nowhere/Else' }).where(eq(setting.key, 'timezone')).run();
    expect(getTimezone()).toBe(installed);
  });

  it.each(['', 'Nowhere/Else', '+05:00', 'america/chicago', "UTC'; reboot"])('cannot be %j', (timezone) => {
    expect(formChangeSchema(timezoneSchema).safeParse({ seen: installed, value: timezone }).success).toBe(false);
  });

  it('is not changed by a form that was filled before another change', () => {
    const save = (seen: string, value: string) =>
      saveFormChange({ seen, value }, getTimezone(), (timezone) => saveTimezone(database, timezone, actor));
    expect(save(installed, 'Asia/Tokyo')).toEqual({ ok: true });
    expect(save(installed, 'Europe/Berlin')).toMatchObject({ ok: false });
    expect(getTimezone()).toBe('Asia/Tokyo');
  });

  it('is offered with names that the machines know too', () => {
    const offered = listTimezones();
    expect(offered).toEqual(expect.arrayContaining(['UTC', 'America/Chicago', 'Asia/Kolkata', 'Europe/Kyiv']));
    for (const outdated of ['Asia/Calcutta', 'Europe/Kiev']) {
      expect(offered).not.toContain(outdated);
      expect(offered).toContain(toCurrentTimezone(outdated));
    }
    expect(offered.filter((name) => !timezoneSchema.safeParse(name).success)).toEqual([]);
  });
});

describe.each([
  { processZone: 'UTC', chosen: 'America/Chicago', hours: [8, 7] },
  { processZone: 'America/Chicago', chosen: 'UTC', hours: [2, 2] },
])('with TZ=$processZone and the setting $chosen', ({ processZone, chosen, hours: [winter, summer] }) => {
  beforeEach(() => {
    vi.stubEnv('TZ', processZone);
    choose(chosen);
  });
  const at = (date: string, hours = 0) => new Date(Date.parse(`${date}T00:00:00Z`) + hours * hour);

  it('a schedule at 03:00 runs at 03:00 of the setting, also when the clocks change, and says so', () => {
    setTime('2027-03-12T12:00:00Z');
    addMissingSchedules(database);
    const timing = cron('0 3 * * *');
    const expected = [
      at('2027-03-13', (winter ?? 0) + 1),
      at('2027-03-14', (summer ?? 0) + 1),
      at('2027-03-15', (summer ?? 0) + 1),
    ];
    const runs: (Date | null)[] = [];
    for (let after = new Date(); runs.length < 3; after = runs.at(-1) ?? after)
      runs.push(findNextRun(timing, after, null));
    expect(runs).toEqual(expected);
    const preview = previewSchedule(database, { taskKey: 'daily_summary', machineId: null, timing });
    expect('runs' in preview && preview.runs.map((run) => run.at.replace(/\s/g, ' '))).toEqual([
      'Mar 13, 2027, 3:00 AM',
      'Mar 14, 2027, 3:00 AM',
      'Mar 15, 2027, 3:00 AM',
    ]);
  });

  it('a schedule at 02:00 runs at 02:00 of the setting and says 2:00', () => {
    setTime('2027-01-15T12:00:00Z');
    addMissingSchedules(database);
    const timing = cron('0 2 * * *');
    expect(findNextRun(timing, new Date(), null)).toEqual(at('2027-01-16', winter));
    const preview = previewSchedule(database, { taskKey: 'daily_summary', machineId: null, timing });
    expect('runs' in preview && preview.runs[0]?.at.replace(/\s/g, ' ')).toBe('Jan 16, 2027, 2:00 AM');
  });

  it('a window opens, and a period of traffic begins, in the timezone of the setting', () => {
    const window = cron('0 2 * * *', [120, 180]);
    const opening = at('2027-01-15', winter);
    const isDueAt = (moment: Date) => findDueRun(window, new Date(opening.getTime() - day / 2), moment, 0) !== null;
    expect(isDueAt(new Date(opening.getTime() - 1000))).toBe(false);
    expect(isDueAt(opening)).toBe(true);
    expect(isDueAt(new Date(opening.getTime() + hour))).toBe(false);
    const midnight = (winter ?? 0) - 2;
    expect(findPeriod(at('2027-01-10', 12), null)).toEqual({
      start: at('2027-01-01', midnight),
      end: at('2027-02-01', midnight),
    });
  });
});

describe('a change of the timezone', () => {
  /** Starts what is due, every half hour, as the worker does each second. */
  function simulate(
    taskKey: TaskKey,
    { from, until, changes }: { from: number; until: number; changes: [number, string][] },
  ) {
    const starts: number[] = [];
    const left = [...changes];
    for (let now = from; now < until; now += 30 * minute) {
      setTime(now);
      const [next] = left;
      if (next && next[0] <= now) {
        choose(next[1]);
        left.shift();
      }
      for (const { machineId = null, dueAt } of findDueTasks(database).filter((due) => due.taskKey === taskKey)) {
        starts.push(now);
        database
          .insert(scheduleRun)
          .values({ taskKey, machineId, dueAt, startedAt: new Date(now), result: 'succeeded' })
          .run();
      }
    }
    return starts;
  }
  const pausesOf = (starts: number[]) => starts.slice(1).map((start, index) => (start - (starts[index] ?? 0)) / hour);
  const start = Date.parse('2027-01-10T00:00:00Z');

  it.each([
    ['UTC', 'America/Los_Angeles'],
    ['America/Los_Angeles', 'Asia/Tokyo'],
    ['Pacific/Kiritimati', 'Pacific/Pago_Pago'],
    ['Pacific/Pago_Pago', 'Pacific/Kiritimati'],
  ])('from %s to %s neither leaves out nor repeats a daily run, at whatever hour', (before, after) => {
    for (const hourOfChange of [1, 7, 9, 13, 20]) {
      database.delete(scheduleRun).run();
      database.delete(schedule).run();
      database.delete(setting).where(eq(setting.key, 'timezone')).run();
      setTime(start);
      choose(before);
      addMissingSchedules(database);
      const changes: [number, string][] = [[start + 3 * day + hourOfChange * hour, after]];
      const starts = simulate('daily_summary', { from: start, until: start + 7 * day, changes });
      const pauses = pausesOf(starts);
      expect(Math.min(...pauses)).toBeGreaterThanOrEqual(12);
      expect(Math.max(...pauses)).toBeLessThanOrEqual(36.5);
      expect(pauses.at(-1)).toBe(24);
      // At 08:00 of the new timezone.
      expect(new Intl.DateTimeFormat('en-GB', { timeZone: after, timeStyle: 'short' }).format(starts.at(-1))).toBe(
        '08:00',
      );
    }
  });

  it('repeats no weekly run of a machine in its window', () => {
    setTime(start);
    choose('Pacific/Kiritimati');
    addMissingSchedules(database);
    const { id: machineId } = prepareMachines(database).addMachine({
      name: 'atlas',
      lifecycle: 'active',
      manageLevel: 'manage',
    });
    const timing = cron('0 2 * * 0', [120, 300]);
    expect(saveSchedule(database, { taskKey: 'full_check', machineId, enabled: true, timing }, actor)).toEqual({
      ok: true,
    });
    const firstRun = simulate('full_check', { from: start, until: start + 8 * day, changes: [] }).at(-1) ?? 0;
    expect(firstRun).toBeGreaterThan(start);
    const changes: [number, string][] = [[firstRun + hour, 'Pacific/Pago_Pago']];
    const starts = simulate('full_check', { from: firstRun + hour, until: firstRun + 9 * day, changes });
    expect(starts).toHaveLength(1);
    expect((starts[0] ?? 0) - firstRun).toBeGreaterThan(6 * day);
  });

  it.each([
    { taskKey: 'fleet_backup', timing: cron('30 2 * * 0'), what: 'a weekly run', expected: '2027-01-24T07:30' },
    {
      taskKey: 'location_database_refresh',
      timing: cron('0 4 2 * *'),
      what: 'a monthly run',
      expected: '2027-02-02T09:00',
    },
    { taskKey: 'fleet_backup', timing: cron('30 2 * * *'), what: 'a daily run', expected: '2027-01-22T07:30' },
  ] as const)('leaves out $what not even when one was started by hand before it', ({ taskKey, timing, expected }) => {
    setTime('2027-01-15T12:00:00Z');
    choose('America/Chicago');
    addMissingSchedules(database);
    database.update(schedule).set(timing).where(eq(schedule.taskKey, taskKey)).run();
    const byHand = new Date('2027-01-21T20:00:00Z');
    database.insert(scheduleRun).values({ taskKey, dueAt: byHand, startedAt: byHand, result: 'succeeded' }).run();
    setTime('2027-01-21T21:00:00Z');
    choose('America/New_York');
    const from = Date.now();
    const [first] = simulate(taskKey, { from, until: from + 14 * day, changes: [] });
    expect(new Date(first ?? 0).toISOString().slice(0, 16)).toBe(expected);
  });

  it('back to the one before changes nothing', () => {
    setTime(start);
    choose('UTC');
    addMissingSchedules(database);
    const starts = simulate('daily_summary', {
      from: start,
      until: start + 4 * day,
      changes: [
        [start + 2 * day + 9 * hour, 'America/Los_Angeles'],
        [start + 2 * day + 10 * hour, 'UTC'],
      ],
    });
    expect(pausesOf(starts)).toEqual([24, 24, 24]);
  });

  it.each(['America/Los_Angeles', 'Asia/Tokyo'])('to %s shows the runs that the scheduler then starts', (after) => {
    setTime(start);
    choose('UTC');
    addMissingSchedules(database);
    simulate('daily_summary', { from: start, until: start + 9 * hour, changes: [] });
    setTime(start + 9 * hour);
    choose(after);
    const shown = listSchedules(database).find(({ taskKey }) => taskKey === 'daily_summary')?.nextRuns ?? [];
    const starts = simulate('daily_summary', { from: Date.now(), until: start + 5 * day, changes: [] });
    expect(shown).toHaveLength(3);
    expect(shown.map(({ at }) => at)).toEqual(starts.slice(0, 3).map((started) => formatMoment(new Date(started))));
  });
});

it('brings the new timezone to each machine that updates itself at a set time, also one with its own schedule', () => {
  vi.stubEnv('FLEET_ADMIN_USER', 'alex');
  const machines = prepareMachines(database);
  const options = { actor, settings: { FLEET_ADMIN_USER: 'alex', FLEET_ADMIN_SSH_KEYS: [], FLEET_DATA_DIRECTORY: '' } };
  const add = (name: string, cronExpression: string | null) => {
    const { id: machineId } = machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage' });
    const wayIn = { host: '100.64.0.9', port: 5822, username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
    database
      .insert(sshAccess)
      .values({ machineId, method: 'fleet_key', status: 'working', ...wayIn })
      .run();
    const timing = { cronExpression, intervalSeconds: cronExpression ? null : 86_400 };
    database
      .insert(schedule)
      .values({ taskKey: 'automatic_updates', machineId, enabled: true, ...timing })
      .run();
    const time = cronExpression && '03:40';
    database.transaction((transaction) =>
      saveAppliedUpdates(transaction, machineId, { isOn: true, time, timezone: installed }),
    );
    return machineId;
  };
  const withTime = add('atlas', '40 3 * * *');
  const withoutTime = add('boreas', null);
  expect(findUnappliedReason(database, withTime)).toBeNull();
  choose('Europe/Berlin');
  expect(findUnappliedReason(database, withTime)).toContain('not changed it on the machine yet');
  expect(findUnappliedReason(database, withoutTime)).toBeNull();
  applyTimezone(database, options);
  expect(database.select().from(job).all()).toMatchObject([{ type: 'apply_update_schedule', machineId: withTime }]);
});
