import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { saveBenchmarkChoice } from '../../src/server/benchmarks/benchmarkSettings';
import type { Database } from '../../src/server/database/connection';
import { event, schedule, scheduleRun, sftpEndpoint, taskRequest } from '../../src/server/database/schema';
import { listJudgedMachines } from '../../src/server/checks/judgedMachines';
import { readTaskMachines } from '../../src/server/machines/checkedMachines';
import { resetSchedule, runTaskNow, saveSchedule } from '../../src/server/schedules/changeSchedules';
import {
  listMachineSchedules,
  listOffTasks,
  listSchedules,
  previewSchedule,
} from '../../src/server/schedules/listSchedules';
import { addMissingSchedules, findDueTasks, readOldestAcceptable } from '../../src/server/schedules/schedules';
import {
  describeTiming,
  readCronExpression,
  taskDefinitions,
  toCronExpression,
  type CalendarChoice,
  type TaskKey,
  type Timing,
} from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

vi.mock(import('../../src/server/formatMoment'), () => ({ formatMoment: (moment: Date) => moment.toISOString() }));

const actor = 'owner@example.dev';
const hour = 3_600_000;
const day = 24 * hour;
const every = (intervalSeconds: number): Timing => ({
  intervalSeconds,
  cronExpression: null,
  windowStart: null,
  windowEnd: null,
});
const cron = (cronExpression: string, window: [number, number] | null = null): Timing => ({
  intervalSeconds: null,
  cronExpression,
  windowStart: window?.[0] ?? null,
  windowEnd: window?.[1] ?? null,
});

let database: Database;
let machines: ReturnType<typeof prepareMachines>;
const addManaged = (name: string, id?: string) =>
  machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage', ...(id && { id }) }).id;

beforeEach(async () => {
  // Nothing may follow it, and no schedule the timezone of Fleet, which is America/Chicago here.
  vi.stubEnv('TZ', 'Asia/Tokyo');
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  database = await createDatabase();
  machines = prepareMachines(database);
  addMissingSchedules(database);
});

const save = (taskKey: TaskKey, timing: Timing, options: { machineId?: string; enabled?: boolean } = {}) =>
  saveSchedule(database, { taskKey, machineId: null, enabled: true, timing, ...options }, actor);
const setTime = (moment: string) => vi.useFakeTimers({ now: new Date(moment), toFake: ['Date'] });
const saveRun = (taskKey: TaskKey, startedAt: Date, machineId: string | null = null) =>
  database.insert(scheduleRun).values({ taskKey, machineId, dueAt: startedAt, startedAt, result: 'succeeded' }).run();
const dueKeys = () => findDueTasks(database).map(({ taskKey }) => taskKey);

describe('a change of a schedule', () => {
  it('works at once, is an event, and can be reset', () => {
    saveRun('fleet_release_check', new Date(Date.now() - 2 * hour));
    expect(dueKeys()).toEqual([]);
    expect(save('fleet_release_check', every(3600))).toEqual({ ok: true });
    expect(dueKeys()).toEqual(['fleet_release_check']);
    expect(database.select().from(event).all()).toMatchObject([
      {
        type: 'schedule_changed',
        message: 'Changed the schedule of "Check for new Fleet versions": Daily → Every hour',
      },
    ]);
    const shown = () => listSchedules(database).find(({ taskKey }) => taskKey === 'fleet_release_check');
    expect(shown()).toMatchObject({ description: 'Every hour', usual: 'Daily' });
    resetSchedule(database, { taskKey: 'fleet_release_check', machineId: null }, actor);
    expect(shown()).toMatchObject({ description: 'Daily', usual: null });
    expect(dueKeys()).toEqual([]);
  });

  it('of a machine wins over the default, and is gone after a reset or when it is the same', () => {
    const machineId = addManaged('atlas');
    addManaged('boreas');
    save('full_check', every(86_400), { machineId });
    const own = () => listMachineSchedules(database, machineId).find(({ taskKey }) => taskKey === 'full_check');
    const usual = () => listSchedules(database).find(({ taskKey }) => taskKey === 'full_check');
    expect(own()).toMatchObject({ description: 'Daily', usual: 'Every 6 hours' });
    expect(usual()).toMatchObject({ description: 'Every 6 hours', ownMachines: [{ name: 'atlas' }] });
    expect(new Set(usual()?.nextRuns.map(({ machineName }) => machineName))).toEqual(new Set(['boreas']));
    // A slower schedule makes no data old too early.
    expect(readOldestAcceptable(database, 'full_check', machineId)).toBe(3 * day);
    expect(readOldestAcceptable(database, 'full_check')).toBe(18 * hour);
    save('full_check', every(3600));
    expect(own()).toMatchObject({ description: 'Daily', usual: 'Every hour' });
    resetSchedule(database, { taskKey: 'full_check', machineId }, actor);
    expect(own()).toMatchObject({ description: 'Every hour', usual: null });
    save('full_check', every(7200), { machineId });
    // The default becomes the same later. The machine still does not follow it.
    save('full_check', every(7200));
    expect(own()).toMatchObject({ description: 'Every 2 hours', usual: 'Every 2 hours' });
    save('full_check', every(3600));
    save('full_check', every(3600), { machineId });
    expect(database.select().from(schedule).where(eq(schedule.machineId, machineId)).all()).toEqual([]);
  });

  it('of the daily summary sends no second one on the same day', () => {
    setTime('2027-01-15T14:00:05Z');
    saveRun('daily_summary', new Date());
    setTime('2027-01-15T18:00:00Z');
    save('daily_summary', cron('0 15 * * *'));
    expect(dueKeys()).not.toContain('daily_summary');
    setTime('2027-01-16T14:59:59Z');
    expect(dueKeys()).not.toContain('daily_summary');
    setTime('2027-01-16T15:00:00Z');
    expect(dueKeys()).toContain('daily_summary');
  });

  it.each([
    ['full_check', every(60), 'every 5 minutes. Each check logs in'],
    ['full_check', cron('*/4 * * * *'), 'every 5 minutes'],
    ['full_check', cron('0,1 3 1 1 *'), 'every 5 minutes'],
    ['daily_summary', cron('0 8,20 * * *'), 'daily. Once a day is enough'],
    ['daily_summary', cron('nonsense'), 'five fields'],
    ['daily_summary', cron('0 0 8 * * *'), 'five fields'],
    ['daily_summary', cron('@daily'), 'five fields'],
    ['daily_summary', cron('0 8 30 2 *'), 'five fields'],
    ['full_check', cron('0 3 * * *', [180, 180]), 'must not end at the time it starts'],
    ['restart_window', every(60), 'when the window starts and ends'],
    ['restart_window', cron('0 3 * * 0'), 'when the window starts and ends'],
    ['restart_window', cron('0 */6 * * *', [180, 300]), 'daily'],
  ] as const)('is refused for %s: %j', (taskKey, timing, problem) => {
    expect(save(taskKey, timing)).toMatchObject({ ok: false, problem: expect.stringContaining(problem) as string });
  });

  it('is refused for a machine that Fleet does not check, and for a task that runs on no machine', () => {
    const { id: machineId } = machines.addMachine({ name: 'atlas', lifecycle: 'draft', manageLevel: 'manage' });
    expect(save('full_check', every(3600), { machineId })).toMatchObject({ ok: false });
    expect(listMachineSchedules(database, machineId)).toEqual([]);
    expect(save('fleet_backup', every(3600), { machineId: addManaged('boreas') })).toMatchObject({ ok: false });
  });

  it.each(['0 2 * * *', '30 2 * * 1-5', '0 8 1,15 * *', '0 8 29 2 *'])('takes %s for a daily task', (expression) => {
    expect(save('daily_summary', cron(expression))).toEqual({ ok: true });
  });
});

describe('the next runs', () => {
  // The ID decides when a machine has its turn. With a random one, a run could be due already, which is shown as "Now".
  const inTheMiddle = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'] as const;
  const fiveSecondsAfterTheHour = '00000000-0000-4000-8000-000000000337';
  const nextOf = (taskKey: TaskKey, timing: Timing) => {
    const result = previewSchedule(database, { taskKey, machineId: null, timing });
    return 'runs' in result ? result.runs.map(({ at }) => at.slice(0, 16)) : result.problem;
  };

  it('stay at the same moment of the day when the clocks change', () => {
    setTime('2027-03-13T00:00:00Z');
    expect(nextOf('specs_refresh', cron('0 14 * * *'))).toEqual([
      '2027-03-13T14:00',
      '2027-03-14T14:00',
      '2027-03-15T14:00',
    ]);
  });

  it('are those that the scheduler then starts', () => {
    for (const id of [addManaged('atlas', inTheMiddle[0]), addManaged('boreas', inTheMiddle[1])]) {
      saveRun('full_check', new Date('2027-01-14T09:00:00Z'), id);
    }
    const timings = [every(3600), cron('0 2 * * *', [120, 300]), cron('30 4 * * *'), cron('0 23 * * 0', [1380, 120])];
    for (const timing of timings) {
      setTime('2027-01-14T09:00:10Z');
      save('full_check', timing);
      const shown = listSchedules(database).find(({ taskKey }) => taskKey === 'full_check')?.nextRuns ?? [];
      expect(shown).toHaveLength(3);
      const preview = previewSchedule(database, { taskKey: 'full_check', machineId: null, timing });
      expect(preview).toEqual({ runs: shown });
      expect(new Set(shown.map((run) => `${run.machineName} ${run.at}`)).size).toBe(3);
      const [first] = shown;
      const at = new Date(first?.at ?? '').getTime();
      const dueAt = (moment: number) =>
        findDueTasks(database, new Date(moment)).filter(({ taskKey }) => taskKey === 'full_check');
      expect(dueAt(at - 1000)).toEqual([]);
      expect(dueAt(at)).not.toEqual([]);
    }
  });

  it('start with now when the turn of a machine has just come, and the scheduler starts it', () => {
    const machineId = addManaged('atlas', fiveSecondsAfterTheHour);
    saveRun('full_check', new Date('2027-01-14T09:00:00Z'), machineId);
    setTime('2027-01-14T09:00:04Z');
    save('full_check', every(3600));
    const look = () => ({
      shown: listMachineSchedules(database, machineId).find(({ taskKey }) => taskKey === 'full_check')?.nextRuns[0]?.at,
      isDue: findDueTasks(database).some(({ taskKey }) => taskKey === 'full_check'),
    });
    expect(look()).toEqual({ shown: expect.stringMatching(/^2027-01-14T09:00:05/) as string, isDue: false });
    setTime('2027-01-14T09:00:10Z');
    expect(look()).toEqual({ shown: 'Now', isDue: true });
  });

  it('begin with the window that is open now', () => {
    const machineId = addManaged('atlas', inTheMiddle[0]);
    setTime('2027-01-14T20:00:00Z');
    save('full_check', cron('0 2 * * *', [120, 300]));
    // A moment after the window opened.
    setTime('2027-01-15T02:00:01Z');
    const [first] = listMachineSchedules(database, machineId)[0]?.nextRuns ?? [];
    expect(first?.at.slice(0, 10)).toBe('2027-01-15');
  });

  it('start with now for a task that is due', () => {
    saveRun('fleet_release_check', new Date(Date.now() - 5 * hour));
    const result = previewSchedule(database, { taskKey: 'fleet_release_check', machineId: null, timing: every(3600) });
    expect(result).toMatchObject({ runs: [{ at: 'Now' }, {}, {}] });
  });
});

describe('a task that Fleet always skips on a machine', () => {
  const notHere = (machineId: string) =>
    listMachineSchedules(database, machineId).flatMap(({ taskKey, notHere: reason }) => (reason ? [taskKey] : []));

  it('says so there, with the choice of the owner for a Proxmox node', () => {
    const values = { lifecycle: 'active', manageLevel: 'manage' } as const;
    const fleetHost = machines.addMachine({ ...values, name: 'atlas', isCentral: true });
    const watched = machines.addMachine({ ...values, name: 'boreas', manageLevel: 'monitor' });
    const node = machines.addNode({ ...values, name: 'copper' });
    expect(notHere(fleetHost.id)).toEqual(['disk_test_short', 'disk_test_long', 'benchmark', 'steal_read']);
    expect(notHere(watched.id)).toEqual(['disk_test_short', 'disk_test_long', 'benchmark']);
    expect(notHere(node.id)).toEqual(['benchmark']);
    expect(notHere(addManaged('dune'))).toEqual([]);
    saveBenchmarkChoice(database, { machineId: node.id, key: 'schedule', isOn: true }, actor);
    expect(notHere(node.id)).toEqual([]);
  });

  it('has no run there among the next runs of the default, and no last one', () => {
    const { id } = machines.addMachine({ name: 'atlas', lifecycle: 'active', isCentral: true });
    const benchmark = () => listSchedules(database).find(({ taskKey }) => taskKey === 'benchmark');
    database
      .insert(scheduleRun)
      .values({ taskKey: 'benchmark', machineId: id, dueAt: new Date(), startedAt: new Date(), result: 'skipped' })
      .run();
    expect(benchmark()).toMatchObject({ nextRuns: [], lastRun: null });
    expect(previewSchedule(database, { taskKey: 'benchmark', machineId: null, timing: cron('0 3 1 * *') })).toEqual({
      runs: [],
    });
    addManaged('boreas');
    expect(new Set(benchmark()?.nextRuns.map(({ machineName }) => machineName))).toEqual(new Set(['boreas']));
  });
});

describe('Run now', () => {
  it('asks for one task, or for one on every machine', () => {
    expect(runTaskNow(database, { taskKey: 'full_check', machineId: null }, actor)).toMatchObject({ ok: false });
    const ids = [addManaged('atlas'), addManaged('boreas')];
    runTaskNow(database, { taskKey: 'full_check', machineId: null }, actor);
    runTaskNow(database, { taskKey: 'fleet_backup', machineId: null }, actor);
    const asked = database.select().from(taskRequest).all();
    expect(asked.map(({ taskKey, machineId }) => [taskKey, machineId])).toEqual([
      ...ids.map((id) => ['full_check', id]),
      ['fleet_backup', null],
    ]);
    expect(listSchedules(database).filter(({ isWaiting }) => isWaiting)).toHaveLength(2);
  });

  it('leaves out machines on which Fleet always skips the task, and says so when none is left', () => {
    machines.addMachine({ name: 'atlas', lifecycle: 'active', isCentral: true });
    const target = { taskKey: 'benchmark', machineId: null } as const;
    expect(runTaskNow(database, target, actor)).toEqual({
      ok: false,
      problem: 'Fleet always skips this task on all of your machines',
    });
    const id = addManaged('boreas');
    expect(runTaskNow(database, target, actor)).toEqual({ ok: true });
    expect(database.select().from(taskRequest).all()).toMatchObject([{ taskKey: 'benchmark', machineId: id }]);
  });
});

it('keeps a notice while something important is off', () => {
  const machineId = addManaged('atlas');
  expect(listOffTasks(database)).toEqual([]);
  save('fleet_release_check', every(86_400), { enabled: false });
  expect(listOffTasks(database)).toEqual([]);
  save('fleet_backup', cron('30 2 * * *'), { enabled: false });
  save('full_check', every(7200), { machineId });
  save('full_check', every(7200), { enabled: false, machineId });
  expect(listOffTasks(database)).toMatchObject([
    { taskKey: 'fleet_backup', machine: null, warning: taskDefinitions.fleet_backup.offWarning },
    { taskKey: 'full_check', machine: { name: 'atlas' } },
  ]);
  expect(listMachineSchedules(database, machineId)[0]).toMatchObject({
    enabled: false,
    description: 'Every 2 hours',
    nextRuns: [],
  });
  resetSchedule(database, { taskKey: 'full_check', machineId }, actor);
  expect(listOffTasks(database)).toHaveLength(1);
});

it('gives no notice where Fleet would skip the task anyway', () => {
  const monthly = cron('0 3 1 * *');
  save('disk_test_long', monthly, { enabled: false, machineId: addManaged('boreas') });
  expect(listOffTasks(database)).toHaveLength(1);
  const { id } = machines.addMachine({ name: 'atlas', lifecycle: 'active', isCentral: true });
  save('disk_test_long', monthly, { enabled: false, machineId: id });
  expect(listOffTasks(database)).toMatchObject([{ machine: { name: 'boreas' } }]);
});

describe('a schedule in words', () => {
  it.each([
    [every(21_600), 'Every 6 hours'],
    [every(2 * 86_400), 'Every 2 days'],
    [every(90), 'Every 90 seconds'],
    [cron('0 8 * * *'), 'Daily, at 08:00'],
    [cron('0 3 * * 0', [180, 300]), 'Weekly, on Sunday, between 03:00 and 05:00'],
    [cron('0 2 1 * *', [120, 300]), 'Monthly, on the 1st, between 02:00 and 05:00'],
    [cron('0 2 12 * *'), 'Monthly, on the 12th, at 02:00'],
    [cron('0 2 L * *'), 'Monthly, on the last day, at 02:00'],
    [cron('0 2 31 * *'), 'Cron expression 0 2 31 * *'],
    [cron('99 2 * * *'), 'Cron expression 99 2 * * *'],
  ])('%j', (timing, text) => expect(describeTiming(timing)).toBe(text));

  it('is read back from the expression of each plain choice', () => {
    const choices: CalendarChoice[] = [
      { every: 'day' },
      { every: 'week', weekday: 6 },
      { every: 'month', day: 28 },
      { every: 'month', day: 'last' },
    ];
    for (const choice of choices) {
      expect(readCronExpression(toCronExpression(choice, 125))).toEqual({ choice, minuteOfDay: 125 });
    }
  });
});

describe('a schedule that is changed soon after a run', () => {
  it('sends no second summary on that day, and none too few', () => {
    setTime('2027-01-14T14:30:00Z');
    saveRun('daily_summary', new Date('2027-01-14T14:00:00Z'));
    save('daily_summary', cron('0 15 * * *'));
    const next = () => listSchedules(database).find(({ taskKey }) => taskKey === 'daily_summary')?.nextRuns[0]?.at;
    expect(next()).toBe('2027-01-15T15:00:00.000Z');
    setTime('2027-01-14T15:00:01Z');
    expect(dueKeys()).not.toContain('daily_summary');
    save('daily_summary', cron('0 12 * * *'));
    expect(next()).toBe('2027-01-15T12:00:00.000Z');
  });

  it('starts at once on a machine that goes back to the default and has missed a run of it, as the preview says', () => {
    const machineId = addManaged('atlas');
    setTime('2027-01-10T12:00:00Z');
    save('full_check', cron('0 3 * * *'));
    save('full_check', cron('0 16 * * 0'), { machineId });
    saveRun('full_check', new Date('2027-01-10T16:00:00Z'), machineId);
    setTime('2027-01-13T18:00:00Z');
    const target = { taskKey: 'full_check' as const, machineId };
    const preview = previewSchedule(database, { ...target, timing: cron('0 3 * * *') });
    expect(preview).toMatchObject({ runs: [{ at: 'Now' }, {}, {}] });
    resetSchedule(database, target, actor);
    expect(listMachineSchedules(database, machineId).find(({ taskKey }) => taskKey === 'full_check')?.nextRuns).toEqual(
      'runs' in preview && preview.runs,
    );
    expect(dueKeys()).toContain('full_check');
  });
});

it('refuses a pause that a task cannot work with, and turns one off whatever its fields hold', () => {
  const longest = 'At least every 15 minutes. Failed messages are retried only when this task runs';
  expect(save('notifications_send', every(86_400))).toEqual({ ok: false, problem: longest });
  expect(save('notifications_send', cron('0 8 * * *'))).toEqual({ ok: false, problem: longest });
  expect(save('notifications_send', cron('*/15 * * * *'))).toEqual({ ok: true });
  expect(save('full_check', cron('* * * * *'), { enabled: false })).toEqual({ ok: true });
  expect(listSchedules(database).find(({ taskKey }) => taskKey === 'full_check')).toMatchObject({
    enabled: false,
    timing: every(21_600),
  });
});

it('keeps the tasks of SFTP storage and those of other machines apart', () => {
  const serverId = addManaged('atlas');
  const addStorage = (name: string) =>
    machines.addMachine({ name, kind: 'sftp', lifecycle: 'active', manageLevel: 'record' }).id;
  const storageId = addStorage('vault');
  const withoutLogin = addStorage('attic');
  database
    .insert(sftpEndpoint)
    .values({
      machineId: storageId,
      host: 'storage.example.dev',
      username: 'alex',
      authMethod: 'password',
      basePath: '/',
      readOnly: null,
    })
    .run();
  const machinesOf = readTaskMachines(database);
  expect(machinesOf('sftp_login_check').map(({ id }) => id)).toEqual([storageId]);
  expect(machinesOf('full_check').map(({ id }) => id)).toEqual([serverId]);
  const judged = listJudgedMachines(database).map(({ id }) => id);
  expect(judged).toEqual([serverId, storageId]);
  expect(judged).not.toContain(withoutLogin);
  expect(listMachineSchedules(database, storageId).map(({ taskKey }) => taskKey)).toEqual([
    'sftp_login_check',
    'sftp_folders_check',
    'sftp_space_check',
  ]);
  expect(findDueTasks(database).some(({ machineId }) => machineId === storageId)).toBe(false);
  expect(save('full_check', every(day / 1000), { machineId: storageId })).toMatchObject({ ok: false });
});
