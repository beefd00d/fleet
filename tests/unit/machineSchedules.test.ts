import { and, eq, isNull } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  integrationState,
  job,
  machine,
  notification,
  schedule,
  scheduleRun,
  taskRequest,
} from '../../src/server/database/schema';
import { listCheckedMachines } from '../../src/server/machines/checkedMachines';
import { notify } from '../../src/server/notifications/notify';
import {
  addMissingSchedules,
  findDueTasks,
  readOldestAcceptable,
  requestTask,
  runScheduledTask,
} from '../../src/server/schedules/schedules';
import { parseWorkerSettings } from '../../src/server/settings';
import { checkAfterJob } from '../../src/worker/checkAfterJob';
import { runDueTasks, type RunningTasks } from '../../src/worker/scheduledTasks';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const work = vi.hoisted(() => ({ readMachine: vi.fn() }));
vi.mock(import('../../src/worker/readMachine/readMachine'), () => ({ readMachine: work.readMachine }));

const hour = 3_600_000;
const { signal } = new AbortController();
const hoursAgo = (hours: number) => new Date(Date.now() - hours * hour);
const inHours = (hours: number) => hoursAgo(-hours);

let database: Database;
let machines: ReturnType<typeof prepareMachines>;
const addManaged = (name: string) =>
  machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage', createdAt: hoursAgo(1000) }).id;

beforeEach(async () => {
  database = await createDatabase();
  machines = prepareMachines(database);
  addMissingSchedules(database);
  work.readMachine.mockReset().mockResolvedValue(undefined);
});

const dueMachines = (now = new Date()) =>
  findDueTasks(database, now)
    .filter(({ taskKey }) => taskKey === 'full_check')
    .map(({ machineId }) => machineId);
const saveRun = (machineId: string, startedAt: Date) =>
  database
    .insert(scheduleRun)
    .values({ taskKey: 'full_check', machineId, dueAt: startedAt, startedAt, result: 'succeeded' })
    .run();
const changeDefault = (values: Partial<typeof schedule.$inferInsert>) =>
  database
    .update(schedule)
    .set(values)
    .where(and(eq(schedule.taskKey, 'full_check'), isNull(schedule.machineId)))
    .run();

describe('a task that runs for each machine', () => {
  it('leaves out machines that Fleet does not log in to', () => {
    const id = addManaged('atlas');
    addManaged('boreas');
    database.update(machine).set({ manageLevel: 'record' }).where(eq(machine.name, 'boreas')).run();
    machines.addMachine({ name: 'cronus', lifecycle: 'draft', manageLevel: 'manage' });
    machines.addMachine({
      name: 'delos',
      lifecycle: 'active',
      manageLevel: 'monitor',
      primaryRoleId: machines.trueNas.id,
    });
    const central = machines.addMachine({ name: 'electra', lifecycle: 'active', isCentral: true }).id;
    expect(listCheckedMachines(database).map((row) => row.id)).toEqual([id, central]);
  });

  it('is due once after a long time without Fleet, and then at the next time of the machine', async () => {
    const id = addManaged('atlas');
    saveRun(id, hoursAgo(200));
    const due = findDueTasks(database).filter(({ machineId }) => machineId === id);
    expect(due).toHaveLength(1);
    await runScheduledTask(
      database,
      due[0] ?? { taskKey: 'full_check', dueAt: new Date() },
      () => Promise.resolve(),
      signal,
    );
    expect(dueMachines()).toEqual([]);
    expect(dueMachines(inHours(6.1))).toEqual([id]);
  });

  it('follows the schedule of the previous machine the default, whether that is slower, faster or off', () => {
    const [slow, fast, off, usual] = ['atlas', 'boreas', 'cronus', 'delos'].map(addManaged);
    for (const id of [slow, fast, off, usual]) saveRun(id ?? '', hoursAgo(3));
    changeDefault({ intervalSeconds: 3600 });
    const add = (values: Partial<typeof schedule.$inferInsert>) =>
      database
        .insert(schedule)
        .values({ taskKey: 'full_check', intervalSeconds: 3600, ...values })
        .run();
    add({ machineId: slow ?? '', intervalSeconds: 4000 * 86_400 });
    add({ machineId: off ?? '', enabled: false });
    expect(new Set(dueMachines())).toEqual(new Set([fast, usual]));

    changeDefault({ enabled: false });
    add({ machineId: fast ?? '' });
    expect(dueMachines()).toEqual([fast]);
  });

  it('follows a change of the schedule without a restart', () => {
    const id = addManaged('atlas');
    changeDefault({ intervalSeconds: 4000 * 86_400 });
    // Its own time in that interval can fall in the next hour, which is once in 80 000 runs.
    saveRun(id, hoursAgo(0.1));
    expect(dueMachines(inHours(1.1))).toEqual([]);
    changeDefault({ intervalSeconds: 3600 });
    expect(dueMachines(inHours(1.1))).toEqual([id]);
  });

  it('waits for the window, also when it was missed', () => {
    const id = addManaged('atlas');
    const now = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const minuteNow = now.getUTCHours() * 60 + now.getUTCMinutes();
    saveRun(id, hoursAgo(400));
    changeDefault({ windowStart: (minuteNow + 120) % 1440, windowEnd: (minuteNow + 180) % 1440 });
    expect(dueMachines(now)).toEqual([]);
    expect(dueMachines(new Date(now.getTime() + 3 * hour - 1))).toEqual([id]);
    expect(dueMachines(new Date(now.getTime() + 3 * hour))).toEqual([]);
  });

  it('is not stopped by a schedule of another task that nobody can read', () => {
    const id = addManaged('atlas');
    database
      .update(schedule)
      .set({ cronExpression: 'nonsense', intervalSeconds: null })
      .where(eq(schedule.taskKey, 'fleet_backup'))
      .run();
    saveRun(id, hoursAgo(20));
    expect(dueMachines()).toEqual([id]);
  });

  it('does not call data old because the owner reads it less often', () => {
    const id = addManaged('atlas');
    const usual = readOldestAcceptable(database, 'full_check', id) ?? 0;
    expect(usual).toBe(18 * hour);
    database
      .insert(schedule)
      .values({ taskKey: 'full_check', machineId: id, intervalSeconds: 7 * 86_400 })
      .run();
    expect(readOldestAcceptable(database, 'full_check', id)).toBe(21 * 24 * hour);
    expect(readOldestAcceptable(database, 'full_check')).toBe(usual);
    changeDefault({ enabled: false });
    expect(readOldestAcceptable(database, 'full_check')).toBeNull();
  });
});

describe('a run that somebody asked for', () => {
  it('starts at once, also when the schedule is off, and only once', async () => {
    const id = addManaged('atlas');
    changeDefault({ enabled: false });
    const ask = () => requestTask(database, { taskKey: 'full_check', machineId: id, actor: 'alex@example.dev' });
    ask();
    ask();
    expect(database.select().from(taskRequest).all()).toHaveLength(1);
    const [due] = findDueTasks(database);
    if (!due) throw new Error('Nothing is due');
    // What is asked for during the run needs another one.
    const askMeanwhile = () => {
      ask();
      return Promise.resolve();
    };
    await runScheduledTask(database, due, askMeanwhile, signal);
    expect(dueMachines()).toEqual([id]);
    await runScheduledTask(database, due, () => Promise.resolve(), signal);
    expect(dueMachines()).toEqual([]);
  });

  it('works for a task of Fleet itself too', () => {
    const ask = () =>
      requestTask(database, { taskKey: 'fleet_release_check', machineId: null, actor: 'alex@example.dev' });
    ask();
    ask();
    expect(findDueTasks(database).map(({ taskKey }) => taskKey)).toEqual(['fleet_release_check']);
  });

  it('comes after a job that changed the machine, also a failed one', () => {
    const id = addManaged('atlas');
    const end = (type: string, status: 'succeeded' | 'failed' | 'queued') =>
      database.transaction((transaction) => {
        const row = transaction.insert(job).values({ type, machineId: id, status }).returning().get();
        checkAfterJob(transaction, row);
      });
    end('test_login', 'succeeded');
    end('lock_down_machine', 'queued');
    expect(database.select().from(taskRequest).all()).toEqual([]);
    end('lock_down_machine', 'failed');
    expect(database.select().from(taskRequest).all()).toMatchObject([{ machineId: id, taskKey: 'full_check' }]);
  });

  it('comes after a fix, which can have put other findings right too', () => {
    const id = addManaged('atlas');
    database.transaction((transaction) => {
      const row = transaction.insert(job).values({ type: 'fix_check', machineId: id, status: 'succeeded' }).returning();
      checkAfterJob(transaction, row.get());
    });
    expect(database.select().from(taskRequest).all()).toMatchObject([{ machineId: id, taskKey: 'full_check' }]);
  });
});

describe('runDueTasks', () => {
  const run = (besideLoop: RunningTasks) =>
    runDueTasks(database, parseWorkerSettings({ FLEET_DATA_DIRECTORY: createTemporaryDirectory() }), {
      signal,
      besideLoop,
    });
  const ask = (machineId: string) => requestTask(database, { taskKey: 'full_check', machineId, actor: 'fleet' });

  it('reads at most 4 machines at once, and none while a job works on it', async () => {
    const ids = ['atlas', 'boreas', 'cronus', 'delos', 'electra', 'faunus'].map(addManaged);
    ids.forEach(ask);
    const [busy = ''] = ids;
    database.insert(job).values({ type: 'lock_down_machine', machineId: busy, status: 'running' }).run();
    const ends: (() => void)[] = [];
    work.readMachine.mockImplementation(() => new Promise<void>((resolve) => ends.push(resolve)));
    const besideLoop: RunningTasks = new Map();
    await run(besideLoop);
    await run(besideLoop);
    expect(work.readMachine).toHaveBeenCalledTimes(4);
    ends.forEach((end) => end());
    await Promise.all(besideLoop.values());
    await run(besideLoop);
    expect(work.readMachine).toHaveBeenCalledTimes(5);
    database.update(job).set({ status: 'succeeded' }).run();
    await run(besideLoop);
    expect(work.readMachine).toHaveBeenCalledTimes(6);
    ends.forEach((end) => end());
    await Promise.all(besideLoop.values());
    expect(database.select().from(taskRequest).all()).toEqual([]);
  });

  it('saves why a run did nothing', async () => {
    ask(addManaged('atlas'));
    work.readMachine.mockResolvedValue({ skipped: 'A job was running on the machine' });
    const besideLoop: RunningTasks = new Map();
    await run(besideLoop);
    await Promise.all(besideLoop.values());
    expect(database.select().from(scheduleRun).all()).toMatchObject([
      { result: 'skipped', skipReason: 'A job was running on the machine' },
    ]);
  });
});

it('asks again for a check that Fleet was stopped in, but not after one that failed', async () => {
  const machineId = addManaged('atlas');
  const due = { taskKey: 'full_check' as const, machineId, dueAt: new Date() };
  const fail = () => Promise.reject(new Error('stopped'));
  await expect(runScheduledTask(database, due, fail, signal)).rejects.toThrow('stopped');
  expect(database.select().from(taskRequest).all()).toEqual([]);
  await expect(runScheduledTask(database, due, fail, AbortSignal.abort())).rejects.toThrow('stopped');
  expect(database.select().from(taskRequest).all()).toMatchObject([{ machineId }]);
});

describe('a poll', () => {
  const due = { taskKey: 'pulse_read' as const, dueAt: new Date() };
  const state = () => database.select().from(integrationState).get();

  it('is only noted in integration_state, and keeps the time of the last good answer', async () => {
    await runScheduledTask(database, due, () => Promise.resolve(), signal);
    const good = state()?.lastSuccessAt;
    expect(good).toBeInstanceOf(Date);
    await expect(runScheduledTask(database, due, () => Promise.reject(new Error('no answer')), signal)).rejects.toThrow(
      'no answer',
    );
    expect(state()).toMatchObject({ integration: 'pulse', problem: 'no answer', lastSuccessAt: good });
    expect(database.select().from(scheduleRun).all()).toEqual([]);
  });

  it('that restarts machines is off until the owner turns it on', () => {
    addManaged('atlas');
    const keys = database.select({ key: schedule.taskKey }).from(schedule).all();
    expect(keys.map(({ key }) => key)).toContain('restart_window');
    expect(findDueTasks(database, inHours(24 * 8)).map(({ taskKey }) => taskKey)).not.toContain('restart_window');
  });
});

it('puts a finding in the outbox once, and not without the finding', () => {
  const machineId = addManaged('atlas');
  const message = {
    dedupeKey: 'firewall_on atlas',
    kind: 'finding' as const,
    machineId,
    title: 'Off',
    body: 'UFW is off',
  };
  expect(() =>
    database.transaction((transaction) => {
      notify(transaction, message);
      throw new Error('The finding was not saved');
    }),
  ).toThrow();
  expect(database.select().from(notification).all()).toEqual([]);
  expect(notify(database, message)).toBe(true);
  expect(notify(database, message)).toBe(false);
  database.delete(machine).where(eq(machine.id, machineId)).run();
  expect(database.select().from(notification).all()).toMatchObject([{ attempts: 0, sentAt: null, machineId: null }]);
});
