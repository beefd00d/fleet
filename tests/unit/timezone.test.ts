import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, job, schedule, scheduleRun, setting, sshAccess, trafficPeriod } from '../../src/server/database/schema';
import { unknownToPulse } from '../../src/server/integrations/pulse';
import { formatMoment } from '../../src/server/formatMoment';
import { saveSchedule } from '../../src/server/schedules/changeSchedules';
import { keepSchedulesInUtc } from '../../src/server/schedules/convertSchedules';
import { readFirstSchedule } from '../../src/server/schedules/firstSchedules';
import { listSchedules } from '../../src/server/schedules/listSchedules';
import { addMissingSchedules, findDueTasks } from '../../src/server/schedules/schedules';
import { followSavedTimezone, getTimezone, saveTimezone } from '../../src/server/timezone';
import { addTraffic } from '../../src/server/traffic/addTraffic';
import { findUnappliedReason, saveAppliedUpdates } from '../../src/server/updatesOfMachines/automaticUpdates';
import {
  correctedTimezoneSchema,
  describeTimezone,
  findTimezone,
  listTimezones,
  taskDefinitions,
  timezoneSchema,
  type Timing,
} from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const installed = 'America/Chicago';
const cron = (cronExpression: string, window: [number, number] | null = null): Timing => ({
  intervalSeconds: null,
  cronExpression,
  windowStart: window?.[0] ?? null,
  windowEnd: window?.[1] ?? null,
});

let database: Database;
const setTime = (moment: string) => vi.useFakeTimers({ now: new Date(moment), toFake: ['Date'] });
const choose = (timezone: string) => {
  expect(saveTimezone(database, timezone, actor)).toEqual({ ok: true });
  expect(getTimezone()).toBe(timezone);
};

beforeEach(async () => {
  // Read once in a process, as the environment cannot change while it runs.
  vi.stubEnv('FLEET_TIMEZONE', installed);
  vi.stubEnv('FLEET_ADMIN_USER', 'alex');
  vi.stubEnv('TZ', 'Asia/Tokyo');
  database = await createDatabase();
  followSavedTimezone(database);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('the timezone of Fleet', () => {
  it('is the one of the installation until the owner saves another, and the last choice counts', () => {
    const moment = new Date('2027-01-15T12:00:00Z');
    expect(getTimezone()).toBe(installed);
    expect(formatMoment(moment)).toContain('6:00');
    choose('Asia/Tokyo');
    choose('Europe/Berlin');
    expect(formatMoment(moment)).toContain('1:00');
    expect(database.select().from(event).all()).toMatchObject([
      { type: 'timezone_changed', message: `Timezone: from ${installed} to Asia/Tokyo`, actor },
      { message: 'Timezone: from Asia/Tokyo to Europe/Berlin' },
    ]);
  });

  it('is still read from a value that an older Fleet saved with the ones before it', () => {
    const value = { timezone: 'Europe/Berlin', earlier: [{ timezone: installed, until: '2027-01-01T12:00:00.000Z' }] };
    database.insert(setting).values({ key: 'timezone', value }).run();
    expect(getTimezone()).toBe('Europe/Berlin');
  });

  it.each(['America/Chicago', '{"timezone":', '"Nowhere/Else"', '{"zone":"Europe/Berlin"}', 'null'])(
    'is the one of the installation when %s is saved, with one line in the log, and can be saved again',
    (text) => {
      addMissingSchedules(database);
      choose('Europe/Berlin');
      const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      database
        .update(setting)
        .set({ value: sql`${text}` })
        .where(eq(setting.key, 'timezone'))
        .run();
      for (let count = 0; count < 3; count += 1) {
        expect(getTimezone()).toBe(installed);
        expect(() => findDueTasks(database)).not.toThrow();
      }
      expect(() => listSchedules(database)).not.toThrow();
      const lines = log.mock.calls.filter(([line]) => String(line).includes('timezone cannot be read'));
      log.mockRestore();
      expect(lines).toHaveLength(1);
      choose('Asia/Tokyo');
    },
  );

  it.each([
    ['america/chicago', 'America/Chicago'],
    ['US/Central', 'America/Chicago'],
    ['Europe/Kiev', 'Europe/Kyiv'],
    ['Etc/UTC', 'UTC'],
  ])('is written the usual way when the installation says %s', (written, usual) => {
    expect(correctedTimezoneSchema.parse(written)).toBe(usual);
  });

  it.each(['', 'Nowhere/Else', '+05:00'])('stops the start when the installation says %j', (written) => {
    expect(correctedTimezoneSchema.safeParse(written).success).toBe(false);
  });

  it.each(['', 'Nowhere/Else', '+05:00', 'america/chicago', 'America/chicago', 'utc', 'US/Central', "UTC'; reboot"])(
    'cannot be %j',
    (timezone) => expect(timezoneSchema.safeParse(timezone).success).toBe(false),
  );
});

describe('the list of timezones', () => {
  const { unitedStates, utc, others } = listTimezones(['America/Chicago', 'Asia/Katmandu']);

  it('has those of the United States from east to west, then UTC, then all others by name, each once', () => {
    expect(unitedStates).toEqual([
      'America/New_York',
      'America/Chicago',
      'America/Denver',
      'America/Phoenix',
      'America/Los_Angeles',
      'America/Anchorage',
      'Pacific/Honolulu',
    ]);
    expect(utc).toBe('UTC');
    expect(others).toEqual(others.toSorted());
    const all = [...unitedStates, utc, ...others];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBeGreaterThan(400);
    expect(others).toContain('Asia/Katmandu');
  });

  it('has names that the server and the machines take', () => {
    for (const outdated of ['Asia/Calcutta', 'Europe/Kiev']) {
      expect(others).not.toContain(outdated);
      expect(others).toContain(findTimezone(outdated));
    }
    const all = [...unitedStates, utc, ...others];
    expect(all.filter((name) => name !== 'Asia/Katmandu' && !timezoneSchema.safeParse(name).success)).toEqual([]);
  });

  it.each([
    ['America/Chicago', 'UTC−06:00', 'UTC−05:00'],
    ['America/Phoenix', 'UTC−07:00', 'UTC−07:00'],
    ['Europe/London', 'UTC+00:00', 'UTC+01:00'],
    ['Asia/Kolkata', 'UTC+05:30', 'UTC+05:30'],
    ['Asia/Kathmandu', 'UTC+05:45', 'UTC+05:45'],
  ])('shows how far %s is from UTC at the moment', (name, winter, summer) => {
    expect(describeTimezone(name, new Date('2027-01-15T12:00:00Z'))).toBe(`${name} (${winter})`);
    expect(describeTimezone(name, new Date('2027-07-15T12:00:00Z'))).toBe(`${name} (${summer})`);
    expect(describeTimezone('UTC')).toBe('UTC');
  });
});

describe('another timezone', () => {
  const addManaged = (name: string) => {
    const { id } = prepareMachines(database).addMachine({ name, lifecycle: 'active', manageLevel: 'manage' });
    const wayIn = { host: '100.64.0.9', port: 5822, username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
    database
      .insert(sshAccess)
      .values({ machineId: id, method: 'fleet_key', status: 'working', ...wayIn })
      .run();
    return id;
  };

  it('moves no run, no billing period and no time on a machine, and starts no job', () => {
    setTime('2027-01-31T15:20:00Z');
    keepSchedulesInUtc(database);
    addMissingSchedules(database);
    const machineId = addManaged('atlas');
    const automatic = { taskKey: 'automatic_updates', machineId, enabled: true, timing: cron('40 9 * * *') } as const;
    expect(saveSchedule(database, automatic, actor)).toEqual({ ok: true });
    database.transaction((transaction) =>
      saveAppliedUpdates(transaction, machineId, { isOn: true, time: '09:40', timezone: 'UTC' }),
    );
    let receivedBytes = 1000;
    const report = (at: string) => {
      const cards = [{ name: 'eth0', addresses: ['203.0.113.7'], receivedBytes, sentBytes: 0 }];
      const snapshot = { ...unknownToPulse, isUp: true, networks: cards, reportedAt: at, startedAt: null };
      database.transaction((transaction) => addTraffic(transaction, { machineId, snapshot, isSameSource: true }));
    };
    report('2027-01-20T12:00:00Z');
    receivedBytes = 2000;
    report('2027-01-31T15:20:00Z');
    /** All that is due in two weeks when nothing runs, and when each task runs next. */
    const look = () => ({
      due: Array.from({ length: 14 * 24 }, (_, hour) =>
        findDueTasks(database, new Date(Date.now() + hour * 3_600_000)).map((due) => [
          due.taskKey,
          due.machineId,
          due.dueAt.toISOString(),
        ]),
      ),
      rows: database.select().from(schedule).all(),
      periods: database.select().from(trafficPeriod).all(),
      unapplied: findUnappliedReason(database, machineId),
      jobs: database.select().from(job).all(),
    });
    const shown = () => listSchedules(database).find(({ taskKey }) => taskKey === 'fleet_backup');
    const before = look();
    expect(before.unapplied).toBeNull();
    expect(before.jobs).toEqual([]);
    expect(shown()).toMatchObject({ description: 'Daily, at 02:30' });
    expect(shown()?.nextRuns[0]?.at).toContain('2:30');
    for (const [timezone, time] of [
      ['Asia/Tokyo', '17:30'],
      ['Pacific/Kiritimati', '22:30'],
      ['America/New_York', '03:30'],
    ] as const) {
      choose(timezone);
      expect(look()).toEqual(before);
      expect(shown()).toMatchObject({ description: `Daily, at ${time}` });
    }
    choose('Asia/Tokyo');
    receivedBytes = 2001;
    report('2027-01-31T15:30:30Z');
    expect(database.select().from(trafficPeriod).all()).toMatchObject([
      { periodStart: new Date('2027-01-01T00:00:00Z'), periodEnd: new Date('2027-02-01T00:00:00Z'), bytesIn: 1001 },
    ]);
  });

  it('is read only by what shows a time or takes one from the owner', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter((file) => /\.tsx?$/.test(file));
    const readers = files.filter((file) => {
      try {
        return /\b(getTimezone|readOffsetMinutes)\(/.test(readFileSync(file, 'utf8'));
      } catch {
        return false;
      }
    });
    expect(readers.toSorted()).toEqual([
      'src/functions/general.ts',
      'src/functions/schedules.ts',
      'src/functions/system.ts',
      'src/server/diagnostics/timeAxis.ts',
      'src/server/formatMoment.ts',
      'src/server/integrations/heartbeatAccess.ts',
      // Only so that the browser writes the times of its own messages in it.
      'src/server/notifications/panel.ts',
      'src/server/schedules/changeSchedules.ts',
      // Once, for what an older Fleet saved.
      'src/server/schedules/convertSchedules.ts',
      'src/server/schedules/listSchedules.ts',
      'src/server/timezone.ts',
      'src/server/updatesOfMachines/readMachineUpdates.ts',
    ]);
  });
});

it('has first schedules at the times of winter in the timezone of the installation, in every season', () => {
  for (const moment of ['2027-01-15T12:00:00Z', '2027-07-15T12:00:00Z']) {
    setTime(moment);
    expect(readFirstSchedule('fleet_backup')).toEqual({ ...cron('30 8 * * *'), enabled: true });
    expect(readFirstSchedule('daily_summary')).toEqual({ ...cron('0 14 * * *'), enabled: true });
    expect(readFirstSchedule('restart_window')).toEqual({ ...cron('0 9 * * 0', [540, 660]), enabled: false });
    expect(readFirstSchedule('benchmark')).toEqual({ ...cron('0 8 1 * *', [480, 660]), enabled: true });
  }
});

describe('schedules of an older Fleet, which were in the timezone of the installation', () => {
  const taskKey = 'full_check';
  const longAgo = new Date('2026-12-01T00:00:00Z');
  /** What becomes of the schedule of a machine, and whether the owner is told to look at it. */
  function convert(timing: Timing, now = '2027-01-15T12:00:00Z') {
    setTime(now);
    const { id: machineId } = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active' });
    database
      .insert(schedule)
      .values({ taskKey, machineId, ...timing, createdAt: longAgo, updatedAt: longAgo })
      .run();
    keepSchedulesInUtc(database);
    const read = () => database.select().from(schedule).where(eq(schedule.machineId, machineId)).get();
    const row = read();
    keepSchedulesInUtc(database);
    expect(read()).toEqual(row);
    const messages = database.select().from(event).all();
    return { row, isTold: messages.some(({ message }) => message.includes('could not be converted exactly')) };
  }

  it.each([
    [cron('0 22 * * 1'), cron('0 4 * * 2')],
    [cron('0 23 * * 6', [1380, 60]), cron('0 5 * * 0', [300, 420])],
    [cron('0 20 L * *'), cron('0 2 1 * *')],
    [cron('30 2 * * 1-5'), cron('30 8 * * 1-5')],
    [cron('30 22 * * 1-5'), cron('30 4 * * 2,3,4,5,6')],
    [cron('0 2,14,20 * * *'), cron('0 2,8,20 * * *')],
    [cron('*/15 * * * *'), cron('*/15 * * * *')],
    [cron('*/30 8-10 * * *'), cron('*/30 14,15,16 * * *')],
    [cron('0 8 29 2 *'), cron('0 14 29 2 *')],
    [
      { ...cron('', [1380, 60]), cronExpression: null, intervalSeconds: 86_400 },
      { ...cron('', [300, 420]), cronExpression: null, intervalSeconds: 86_400 },
    ],
  ])('%j is %j in UTC, and counts as unchanged', (before, after) => {
    const { row, isTold } = convert(before);
    expect(row).toMatchObject({ ...after, updatedAt: longAgo });
    expect(isTold).toBe(false);
  });

  it.each([
    [cron('0 22 28 * *'), cron('0 4 28 * *')],
    [cron('0 2,22 * * 1'), cron('0 4,8 * * 1')],
    [cron('0 22 * * MON'), cron('0 4 * * MON')],
    [cron('0 JAN * * *'), cron('0 JAN * * *')],
  ])('%j becomes %j, and the owner is told to look at it', (before, after) => {
    const { row, isTold } = convert(before);
    expect(row).toMatchObject({ ...after, updatedAt: new Date('2027-01-15T12:00:00Z') });
    expect(isTold).toBe(true);
  });

  it('take the first schedule of now when they were the first one, so that in summer nothing looks changed or runs twice', () => {
    setTime('2027-07-15T12:00:00Z');
    const { enabled, ...first } = taskDefinitions.daily_summary.first;
    expect(enabled).toBe(true);
    database
      .insert(schedule)
      .values({ taskKey: 'daily_summary', ...first, createdAt: longAgo, updatedAt: longAgo })
      .run();
    // 08:00 in summer. The new time is an hour later.
    const ranAt = new Date('2027-07-15T13:00:00Z');
    database
      .insert(scheduleRun)
      .values({ taskKey: 'daily_summary', dueAt: ranAt, startedAt: ranAt, result: 'succeeded' })
      .run();
    setTime('2027-07-15T13:30:00Z');
    keepSchedulesInUtc(database);
    addMissingSchedules(database);
    const shown = listSchedules(database).find((one) => one.taskKey === 'daily_summary');
    expect(shown).toMatchObject({ usual: null, description: 'Daily, at 09:00' });
    const isDue = (now: string) => findDueTasks(database, new Date(now)).some((due) => due.taskKey === 'daily_summary');
    expect(isDue('2027-07-15T14:00:01Z')).toBe(false);
    expect(isDue('2027-07-16T14:00:01Z')).toBe(true);
  });

  it('follow the timezone that counted then, also when the owner had chosen another one', () => {
    choose('Asia/Tokyo');
    addMissingSchedules(database);
    const values = { cronExpression: taskDefinitions.fleet_backup.first.cronExpression, updatedAt: longAgo };
    database.update(schedule).set(values).where(eq(schedule.taskKey, 'fleet_backup')).run();
    expect(convert(cron('0 3 * * 0')).row).toMatchObject(cron('0 18 * * 6'));
    // The first one too: it ran at 02:30 in Tokyo.
    const backup = database.select().from(schedule).where(eq(schedule.taskKey, 'fleet_backup')).get();
    expect(backup).toMatchObject({ ...cron('30 17 * * *'), updatedAt: longAgo });
  });

  it.each([
    ['Asia/Kathmandu', '*/15 * * * *', '*/15 * * * *'],
    ['Asia/Kolkata', '*/30 * * * ?', '*/30 * * * ?'],
    ['Asia/Kolkata', '0 2 * * ?', '30 20 * * ?'],
  ])('in %s, %s becomes %s without a question', (timezone, before, after) => {
    choose(timezone);
    const { row, isTold } = convert(cron(before));
    expect(row).toMatchObject({ cronExpression: after, updatedAt: longAgo });
    expect(isTold).toBe(false);
  });

  it('bring the billing periods along, without their bytes', () => {
    const { id: machineId } = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active' });
    const values = { machineId, bytesIn: 5, bytesOut: 7, complete: true };
    database
      .insert(trafficPeriod)
      .values([
        { ...values, periodStart: new Date('2026-12-01T06:00:00Z'), periodEnd: new Date('2027-01-01T06:00:00Z') },
        { ...values, periodStart: new Date('2027-01-01T06:00:00Z'), periodEnd: new Date('2027-02-01T06:00:00Z') },
      ])
      .run();
    keepSchedulesInUtc(database);
    expect(database.select().from(trafficPeriod).orderBy(trafficPeriod.periodStart).all()).toMatchObject([
      { ...values, periodStart: new Date('2026-12-01T00:00:00Z'), periodEnd: new Date('2027-01-01T00:00:00Z') },
      { ...values, periodStart: new Date('2027-01-01T00:00:00Z'), periodEnd: new Date('2027-02-01T00:00:00Z') },
    ]);
  });
});
