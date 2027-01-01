import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, job, jobStep, schedule, scheduleRun, setting } from '../../src/server/database/schema';
import { listRuns, readDiagnostics } from '../../src/server/diagnostics/readDiagnostics';
import { describeSpread } from '../../src/server/diagnostics/spread';
import { interruptedNote } from '../../src/server/jobs/claimJob';
import { failInterruptedRuns, findDueTasks, requestTask, type DueTask } from '../../src/server/schedules/schedules';
import { parseWorkerSettings } from '../../src/server/settings';
import { readWorkLimits, saveWorkLimits } from '../../src/server/workLimits';
import { formatDuration } from '../../src/components/diagnostics/diagnosticsText';
import {
  fleetItself,
  workLimitsSchema,
  type DiagnosticsRequest,
  type RunTimings,
  type WaitReason,
} from '../../src/shared';
import { runDueTasks, type RunningTasks } from '../../src/worker/scheduledTasks';
import { noteWait, startLook, takeWaits } from '../../src/worker/waits';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const work = vi.hoisted(() => ({ readMachine: vi.fn() }));
vi.mock(import('../../src/worker/readMachine/readMachine'), () => ({ readMachine: work.readMachine }));

const second = 1000;
const hour = 3_600_000;
const day = 24 * hour;
const actor = 'alex@example.dev';
const now = Date.now();

let database: Database;
let machines: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  database = await createDatabase();
  machines = prepareMachines(database);
  work.readMachine.mockReset().mockResolvedValue(undefined);
});
const addManaged = (name: string) => machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage' }).id;

const everything: DiagnosticsRequest = { view: 'tasks', period: 'week', perMachine: false, machine: null, work: null };
const read = (request: Partial<DiagnosticsRequest> = {}) => readDiagnostics(database, { ...everything, ...request });

interface Run {
  machineId?: string | null;
  taskKey?: string;
  ago?: number;
  took?: number | null;
  waited?: number;
  result?: 'running' | 'succeeded' | 'failed' | 'skipped';
  timings?: RunTimings;
}
function addRun({
  machineId = null,
  taskKey = 'full_check',
  ago = hour,
  took = second,
  waited = 0,
  result,
  timings,
}: Run) {
  const startedAt = now - ago;
  database
    .insert(scheduleRun)
    .values({
      taskKey,
      machineId,
      dueAt: new Date(startedAt - waited),
      startedAt: new Date(startedAt),
      finishedAt: took === null ? null : new Date(startedAt + took),
      result: result ?? 'succeeded',
      timings: { waited, ...timings },
    })
    .run();
}

describe('the numbers', () => {
  it('gives only values that were measured', () => {
    expect(describeSpread([])).toBeNull();
    expect(describeSpread([7])).toEqual({ median: 7, percentile95: 7, slowest: 7 });
    // Not in the order of texts, in which 100 comes before 9.
    expect(describeSpread([100, 9, 20, 3])).toEqual({ median: 9, percentile95: 100, slowest: 100 });
    const hundred = Array.from({ length: 100 }, (_, index) => 100 - index);
    expect(describeSpread(hundred)).toEqual({ median: 50, percentile95: 95, slowest: 100 });
  });

  it.each([
    [0, '0 ms'],
    [999, '999 ms'],
    [3440, '3.4 s'],
    [59_940, '59.9 s'],
    [59_960, '1 min'],
    [125_000, '2 min 5 s'],
    [3_599_800, '1 h'],
    [3 * hour + 4 * 60_000, '3 h 4 min'],
    [day - 1, '1 d'],
    [3 * day + 2 * hour, '3 d 2 h'],
  ])('writes %i ms as %s', (milliseconds, text) => {
    expect(formatDuration(milliseconds)).toBe(text);
  });
});

describe('the runs of scheduled tasks', () => {
  it('are counted for all machines or for each, in the period and with the filters', () => {
    const [atlas = '', boreas = ''] = ['atlas', 'boreas'].map(addManaged);
    addRun({ machineId: atlas, took: 2000, waited: 5000 });
    addRun({ machineId: atlas, took: 4000, ago: 2 * hour, result: 'failed' });
    addRun({ machineId: boreas, took: 9000, ago: 2 * day });
    addRun({ taskKey: 'fleet_backup', took: 300, ago: 20 * day });
    addRun({ taskKey: 'of_another_version' });
    expect(read({ work: 'of_another_version' })).toEqual([]);

    expect(read()).toMatchObject([
      {
        work: 'full_check',
        title: 'Full setup check',
        machine: null,
        runs: 3,
        failed: 1,
        duration: { median: 4000, percentile95: 9000, slowest: 9000 },
        waiting: { median: 0, slowest: 5000 },
        lastState: 'succeeded',
      },
    ]);
    expect(read({ period: 'day' })).toMatchObject([{ runs: 2 }]);
    expect(read({ period: 'month' }).map((row) => row.work)).toEqual(
      expect.arrayContaining(['full_check', 'fleet_backup']),
    );
    expect(read({ perMachine: true }).map((row) => [row.machine?.name, row.runs])).toEqual(
      expect.arrayContaining([
        ['atlas', 2],
        ['boreas', 1],
      ]),
    );
    expect(read({ machine: boreas })).toMatchObject([{ runs: 1 }]);
    expect(read({ machine: fleetItself, period: 'month', perMachine: true })).toMatchObject([
      { work: 'fleet_backup', machine: { id: fleetItself, name: 'Fleet itself' } },
    ]);
    expect(read({ work: 'fleet_backup', period: 'month' })).toMatchObject([{ runs: 1 }]);
  });

  it('do not take the time that Fleet was off for the time that a run took', () => {
    addRun({ took: 2000 });
    addRun({ took: null, result: 'running', ago: 5 * hour, timings: { waits: { limit: 4000 } } });
    failInterruptedRuns(database);
    addRun({ took: 1, result: 'skipped', ago: 6 * hour });
    addRun({ took: null, result: 'running', ago: 7 * hour });
    expect(read()).toMatchObject([{ runs: 4, failed: 0, duration: { median: 2000, slowest: 2000 } }]);
    const { runs } = listRuns(database, { ...everything, work: 'full_check', step: null, order: 'slowest', page: 1 });
    expect(runs.map(({ state, duration }) => [state, duration])).toEqual([
      ['succeeded', 2000],
      ['interrupted', null],
      ['skipped', null],
      ['running', null],
    ]);
    expect(runs[1]?.waits).toEqual([{ reason: 'limit', milliseconds: 4000 }]);
  });

  it('are listed one by one, a page at a time', () => {
    const atlas = addManaged('atlas');
    for (let index = 1; index <= 25; index += 1)
      addRun({ machineId: atlas, took: index * second, ago: index * 60_000 });
    const readEntry = { machineId: atlas, login: 900, program: 2100, save: 8, answerBytes: 32_000 };
    addRun({ machineId: atlas, ago: 1, took: 500, timings: { reads: [readEntry] } });
    const list = (order: 'newest' | 'slowest', page: number) =>
      listRuns(database, { ...everything, work: 'full_check', step: null, order, page });
    const { total, runs } = list('newest', 1);
    expect(total).toBe(26);
    expect(runs).toHaveLength(20);
    expect(runs[0]).toMatchObject({ duration: 500, reads: [{ machineName: 'atlas', login: 900 }] });
    expect(list('newest', 2).runs).toHaveLength(6);
    expect(list('slowest', 1).runs[0]).toMatchObject({ duration: 25 * second, machineName: 'atlas' });
  });
});

describe('jobs and their steps', () => {
  it('are counted by type and step, without the time before a second try', () => {
    const atlas = addManaged('atlas');
    const add = (values: Partial<typeof job.$inferInsert>, steps: Partial<typeof jobStep.$inferInsert>[]) => {
      const { id } = database
        .insert(job)
        .values({ type: 'lock_down_machine', machineId: atlas, createdAt: new Date(now - 5 * hour), ...values })
        .returning()
        .get();
      steps.forEach((step, order) =>
        database
          .insert(jobStep)
          .values({ jobId: id, order, key: 'lockdown', ...step })
          .run(),
      );
      return id;
    };
    const at = (ago: number) => new Date(now - ago);
    const times = { startedAt: at(hour), finishedAt: at(hour - 60_000) };
    const again = add({ status: 'succeeded', queuedAt: at(hour + 2000), ...times }, [
      { status: 'succeeded', ...times },
    ]);
    const cut = { startedAt: at(4 * hour), finishedAt: at(2 * hour) };
    add({ status: 'failed', queuedAt: at(5 * hour), ...cut }, [{ status: 'failed', error: interruptedNote, ...cut }]);
    // Of an older version: nobody knows when it was queued.
    add({ status: 'succeeded', queuedAt: null, ...times }, []);
    // Waits for its second try, and its first one has a start.
    add({ status: 'queued', startedAt: at(2 * hour), queuedAt: at(hour) }, [{ status: 'pending' }]);

    expect(read({ view: 'jobs' })).toMatchObject([
      {
        title: 'Close public SSH',
        runs: 3,
        failed: 0,
        duration: { slowest: 60_000 },
        waiting: { median: 2000, slowest: hour },
      },
    ]);
    expect(read({ view: 'steps', perMachine: true })).toMatchObject([
      { step: 'lockdown', machine: { name: 'atlas' }, runs: 2, duration: { slowest: 60_000 }, waiting: null },
    ]);
    const request = { ...everything, work: 'lock_down_machine', order: 'newest', page: 1 } as const;
    expect(listRuns(database, { ...request, view: 'steps', step: 'lockdown' }).runs).toMatchObject([
      { jobId: again, state: 'succeeded' },
      { state: 'interrupted', duration: null },
    ]);
    expect(listRuns(database, { ...request, view: 'jobs', step: null })).toMatchObject({ total: 3 });
  });
});

describe('why a task waited', () => {
  let start = now;
  const due = (values: Partial<DueTask> = {}): DueTask => ({
    taskKey: 'full_check',
    machineId: 'one',
    dueAt: new Date(start),
    ...values,
  });
  const lookAt = (seconds: number) => start + seconds * second;
  const look = (seconds: number, reason?: WaitReason, values?: Partial<DueTask>) => {
    startLook(lookAt(seconds));
    if (reason) noteWait(due(values), reason, lookAt(seconds));
  };
  // The looks of the test before are long ago.
  beforeEach(() => (start += day));

  it('adds up what the worker saw', () => {
    look(-1);
    look(0, 'job');
    look(4, 'limit');
    look(8, 'limit');
    startLook(lookAt(9));
    expect(takeWaits(due(), lookAt(9))).toEqual({ waited: 9000, waits: { job: 4000, limit: 5000 } });
    // Forgotten with the start.
    startLook(lookAt(10));
    expect(takeWaits(due(), lookAt(10))).toEqual({ waited: 1000 });
  });

  it('says that Fleet was off or busy when it did not look', () => {
    look(-100);
    look(600, 'limit');
    startLook(lookAt(1000));
    expect(takeWaits(due(), lookAt(1000))).toEqual({ waited: 1_000_000, waits: { fleet: 940_000, limit: 60_000 } });
  });

  it('counts no time in which the task was not due or could not run', () => {
    // A machine that could not be checked while the worker looked.
    look(5000, 'limit');
    look(5001);
    look(5002);
    startLook(lookAt(5003));
    expect(takeWaits(due(), lookAt(5003))).toEqual({ waited: 1000 });
    // At the start of the worker: a schedule that was changed just before.
    startLook(lookAt(9000));
    startLook(lookAt(9001));
    const changed = due({ machineId: 'two', waitsFrom: new Date(lookAt(9001)) });
    expect(takeWaits(changed, lookAt(9001))).toEqual({ waited: 0 });
  });

  it('starts at nothing for a new machine, however old the schedule is', () => {
    database
      .insert(schedule)
      .values({ taskKey: 'full_check', intervalSeconds: 21_600, createdAt: new Date(now - 30 * day) })
      .run();
    addManaged('atlas');
    const [first] = findDueTasks(database, new Date(now));
    expect(first?.dueAt.getTime()).toBeLessThan(now - 29 * day);
    expect(first?.waitsFrom).toEqual(new Date(now));
  });

  it('hears of a run that waits for its window, but not of one that is not due', () => {
    const atlas = addManaged('atlas');
    const moment = new Date(2026, 5, 10, 12, 0);
    const minutesOfHour = 60;
    database
      .insert(schedule)
      .values({
        taskKey: 'full_check',
        intervalSeconds: 3600,
        windowStart: 2 * minutesOfHour,
        windowEnd: 4 * minutesOfHour,
        createdAt: new Date(moment.getTime() - 9 * day),
        updatedAt: new Date(moment.getTime() - 9 * day),
      })
      .run();
    const noteClosed = vi.fn();
    const lastRun = (startedAt: Date) =>
      database
        .insert(scheduleRun)
        .values({ taskKey: 'full_check', machineId: atlas, dueAt: startedAt, startedAt })
        .run();
    lastRun(new Date(moment.getTime() - 2 * day));
    expect(findDueTasks(database, moment, noteClosed)).toEqual([]);
    expect(noteClosed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ machineId: atlas }));
    lastRun(new Date(moment.getTime() - hour / 2));
    expect(findDueTasks(database, moment, noteClosed)).toEqual([]);
    expect(noteClosed).toHaveBeenCalledOnce();
  });
});

describe('the limits', () => {
  it('have bounds, first values and one event for a change', () => {
    expect(readWorkLimits(database)).toEqual({ machinesAtOnce: 4, jobsAtOnce: 3 });
    for (const wrong of [{ machinesAtOnce: 11 }, { machinesAtOnce: 0 }, { jobsAtOnce: 1 }, { jobsAtOnce: 5 }]) {
      const { error } = workLimitsSchema.safeParse({ machinesAtOnce: 4, jobsAtOnce: 3, ...wrong });
      expect(error?.issues[0]?.message).toBe(
        'machinesAtOnce' in wrong ? 'Enter a number from 1 to 10' : 'Enter a number from 2 to 4',
      );
    }
    saveWorkLimits(database, { machinesAtOnce: 2, jobsAtOnce: 3 }, actor);
    saveWorkLimits(database, { machinesAtOnce: 2, jobsAtOnce: 3 }, actor);
    expect(readWorkLimits(database)).toEqual({ machinesAtOnce: 2, jobsAtOnce: 3 });
    expect(database.select().from(event).all()).toMatchObject([
      { type: 'limits_changed', message: expect.stringContaining('to 2 machines and 3 jobs') as string, actor },
    ]);
    database.update(setting).set({ value: 'damaged' }).run();
    expect(readWorkLimits(database)).toEqual({ machinesAtOnce: 4, jobsAtOnce: 3 });
  });

  it('hold for the next look of the worker, and the runs say that they waited for a place', async () => {
    const ids = ['atlas', 'boreas', 'cronus'].map(addManaged);
    const dueAt = new Date();
    ids.forEach((machineId) => requestTask(database, { taskKey: 'full_check', machineId, actor }));
    const settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: createTemporaryDirectory() });
    const { signal } = new AbortController();
    const besideLoop: RunningTasks = new Map();
    const look = () => runDueTasks(database, settings, { signal, besideLoop });
    const ends: (() => void)[] = [];
    work.readMachine.mockImplementation(({ machineId, reads }: { machineId: string; reads: object[] }) => {
      reads.push({ machineId, login: 1, program: 2, save: 3, answerBytes: 4 });
      return new Promise<void>((resolve) => ends.push(resolve));
    });
    vi.useFakeTimers({ toFake: ['Date'], now: dueAt });
    try {
      saveWorkLimits(database, { machinesAtOnce: 1, jobsAtOnce: 3 }, actor);
      await look();
      expect(work.readMachine).toHaveBeenCalledTimes(1);
      vi.setSystemTime(dueAt.getTime() + 5000);
      await look();
      expect(work.readMachine).toHaveBeenCalledTimes(1);
      saveWorkLimits(database, { machinesAtOnce: 10, jobsAtOnce: 3 }, actor);
      await look();
      expect(work.readMachine).toHaveBeenCalledTimes(3);
      ends.forEach((end) => end());
      await Promise.all(besideLoop.values());
    } finally {
      vi.useRealTimers();
    }
    const timings = database.select({ timings: scheduleRun.timings }).from(scheduleRun).all();
    expect(timings.filter((row) => row.timings?.waits?.limit === 5000)).toHaveLength(2);
    expect(timings.every((row) => row.timings?.reads?.length === 1)).toBe(true);
  });
});
