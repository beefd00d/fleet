import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { integrationState, pollHour, scheduleRun } from '../../src/server/database/schema';
import { bucketOf, describeBuckets } from '../../src/server/diagnostics/durationBuckets';
import { readDiagnostics } from '../../src/server/diagnostics/readDiagnostics';
import { findPollsCountedSince, readPollPoints } from '../../src/server/diagnostics/readPolls';
import { readRunningAtOnce } from '../../src/server/diagnostics/readRunningAtOnce';
import { describeSpread } from '../../src/server/diagnostics/spread';
import { readWorkTimes } from '../../src/server/diagnostics/readWorkTimes';
import { saveHeartbeat } from '../../src/server/integrations/heartbeatAccess';
import { describePollRun, savePollHours } from '../../src/server/schedules/pollHours';
import { removeOldRuns, requestTask, type TaskOutcome } from '../../src/server/schedules/schedules';
import { parseWorkerSettings } from '../../src/server/settings';
import type { DurationBuckets, PollState, TaskKey } from '../../src/shared';
import { measurePoll, savePollRecord } from '../../src/worker/pollRecord';
import { runDueTasks, type RunningTasks } from '../../src/worker/scheduledTasks';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;
/** At the beginning of an hour. */
const noon = Date.UTC(2027, 0, 10, 12);

let database: Database;
beforeEach(async () => {
  database = await createDatabase();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const hoursOf = () => database.select().from(pollHour).orderBy(pollHour.taskKey, pollHour.hour).all();

describe('the buckets of durations', () => {
  const countAll = (durations: number[]) => {
    const buckets: DurationBuckets = {};
    for (const duration of durations) buckets[bucketOf(duration)] = (buckets[bucketOf(duration)] ?? 0) + 1;
    return buckets;
  };

  it('stand for every duration with at most 6% difference, and 5% from 100 ms', () => {
    for (let duration = 1; duration < 3_000_000; duration += Math.ceil(duration / 500)) {
      const near = describeBuckets(countAll([duration]), Infinity)?.median ?? 0;
      expect(Math.abs(near - duration) / duration).toBeLessThanOrEqual(duration < 100 ? 0.06 : 0.05);
    }
  });

  it('give nearly the median and 95% that were measured, and never more than the slowest', () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (const longest of [20, 400, 9000, 3_600_000]) {
      const durations = Array.from({ length: 999 }, () => Math.ceil(longest * random() ** 3));
      const exact = describeSpread(durations);
      const near = describeBuckets(countAll(durations), Math.max(...durations));
      if (!exact || !near) throw new Error('No durations');
      expect(Math.abs(near.median - exact.median)).toBeLessThanOrEqual(exact.median * 0.06);
      expect(Math.abs(near.percentile95 - exact.percentile95)).toBeLessThanOrEqual(exact.percentile95 * 0.06);
      expect(near.slowest).toBe(exact.slowest);
      expect(near.percentile95).toBeLessThanOrEqual(near.slowest);
    }
  });

  it('work for nothing, for no time at all and for whole milliseconds', () => {
    expect(describeBuckets({}, 0)).toBeNull();
    expect(describeBuckets(countAll([0]), 0)).toEqual({ median: 0, percentile95: 0, slowest: 0 });
    for (const duration of [1, 2, 3, 4, 5, 6, 7])
      expect(describeBuckets(countAll([duration, 1000, 1000]), 1000)).toMatchObject({ slowest: 1000 });
    for (const duration of [1, 2, 3, 4, 5, 6, 7])
      expect(describeBuckets(countAll([duration]), 1000)?.median).toBe(duration);
  });
});

describe('the record of the polls', () => {
  const { signal } = new AbortController();
  const poll = (
    at: number,
    took: number,
    { end = () => undefined, taskKey = 'pulse_read', stop = signal }: Partial<PollOptions> = {},
  ) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'], now: at });
    return measurePoll(
      taskKey,
      async () => {
        vi.advanceTimersByTime(took);
        return end();
      },
      stop,
    ).catch(() => undefined);
  };
  interface PollOptions {
    end: () => TaskOutcome;
    taskKey: TaskKey;
    stop: AbortSignal;
  }
  const fail = () => {
    throw new Error('No answer');
  };

  it('adds to the same hour over several savings, and counts nothing twice', async () => {
    await poll(noon + minute, 100);
    await poll(noon + 2 * minute, 300);
    expect(hoursOf()).toEqual([]);
    savePollRecord(database);
    savePollRecord(database);
    await poll(noon + 3 * minute, 2000, { end: fail });
    await poll(noon + 4 * minute, 5, { end: () => ({ skipped: 'Not set up' }) });
    savePollRecord(database);
    expect(hoursOf()).toMatchObject([
      {
        taskKey: 'pulse_read',
        hour: new Date(noon),
        runs: 4,
        succeededRuns: 2,
        failedRuns: 1,
        succeededTime: 400,
        failedTime: 2000,
        slowestSucceeded: 300,
        slowestFailed: 2000,
        succeededBuckets: { [bucketOf(100)]: 1, [bucketOf(300)]: 1 },
        failedBuckets: { [bucketOf(2000)]: 1 },
        lastAt: new Date(noon + 4 * minute),
        lastState: 'skipped',
      },
    ]);
  });

  it('counts a run in the hour in which it started, also when it ended and was saved in the next', async () => {
    await poll(noon + hour - second, 5 * second);
    await poll(noon + hour, 100);
    savePollRecord(database);
    expect(hoursOf()).toMatchObject([
      { hour: new Date(noon), runs: 1, succeededTime: 5000 },
      { hour: new Date(noon + hour), runs: 1, succeededTime: 100 },
    ]);
  });

  it('keeps what could not be saved for the next time, and says so once', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await poll(noon, 100);
    await poll(noon, 50, { taskKey: 'heartbeat_send' });
    // Fails at the second row, after the first was written.
    database.$client.exec(
      `create trigger refuse before insert on poll_hour when new.task_key = 'heartbeat_send' begin select raise(abort, 'full'); end`,
    );
    savePollRecord(database);
    savePollRecord(database);
    expect(hoursOf()).toEqual([]);
    expect(write).toHaveBeenCalledTimes(1);
    database.$client.exec('drop trigger refuse');
    await poll(noon + minute, 200);
    savePollRecord(database);
    savePollRecord(database);
    expect(hoursOf().map(({ taskKey, runs }) => [taskKey, runs])).toEqual([
      ['heartbeat_send', 1],
      ['pulse_read', 2],
    ]);
  });

  it('keeps them while the disk is full, without an error, and saves them once when there is room', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const hours = 300;
    for (let index = 0; index < hours; index += 1) await poll(noon + index * hour, 100);
    const readPragma = (text: string) => Number(database.$client.pragma(text, { simple: true }));
    const limitBefore = readPragma('max_page_count');
    // SQLite's own limit gives the error of a full disk.
    readPragma(`max_page_count = ${readPragma('page_count')}`);
    expect(() => savePollRecord(database)).not.toThrow();
    savePollRecord(database);
    expect(hoursOf()).toEqual([]);
    expect(log.mock.calls.join()).toContain('database or disk is full');
    expect(log).toHaveBeenCalledTimes(1);
    await poll(noon + minute, 100);
    readPragma(`max_page_count = ${limitBefore}`);
    savePollRecord(database);
    savePollRecord(database);
    expect(hoursOf()).toHaveLength(hours);
    expect(hoursOf().reduce((sum, { runs }) => sum + runs, 0)).toBe(hours + 1);
  });

  it('drops the oldest hours when they could not be saved for more than a week', async () => {
    const kept = 2000;
    for (let index = 0; index < kept + 5; index += 1) await poll(noon + index * hour, 100);
    savePollRecord(database);
    expect(hoursOf()).toHaveLength(kept);
    expect(hoursOf()[0]?.hour).toEqual(new Date(noon + 5 * hour));
  });

  it('does not call a run failed that ended because the worker stops', async () => {
    await poll(noon, 100, { end: fail, stop: AbortSignal.abort() });
    savePollRecord(database);
    expect(hoursOf()).toMatchObject([{ runs: 1, succeededRuns: 0, failedRuns: 0, lastState: 'interrupted' }]);
  });

  it('calls the heartbeat failed, and not skipped, when it is withheld because the web app does not respond', async () => {
    const received: string[] = [];
    const server = createServer((request, response) => {
      received.push(request.url ?? '');
      response.end('OK');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void server.close());
    const settings = parseWorkerSettings({
      FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
      // Nothing listens in it, as when the web app is down.
      FLEET_SOCKET_DIRECTORY: createTemporaryDirectory(),
      FLEET_SECRET_KEY: 'a'.repeat(64),
    });
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/example`;
    expect(await saveHeartbeat(database, settings, address, 'test')).toEqual({ ok: true });
    received.length = 0;
    requestTask(database, { taskKey: 'heartbeat_send', machineId: null, actor: 'test' });
    const besideLoop: RunningTasks = new Map();
    await runDueTasks(database, settings, { signal, besideLoop });
    await Promise.all(besideLoop.values());
    savePollRecord(database);
    expect(received).toEqual([]);
    expect(hoursOf().filter(({ taskKey }) => taskKey === 'heartbeat_send')).toMatchObject([
      { runs: 1, succeededRuns: 0, failedRuns: 1, lastState: 'failed' },
    ]);
  });

  it('is written for what the worker runs, and the run itself writes nothing into it', async () => {
    const settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: createTemporaryDirectory() });
    const notSetUp = [
      'pulse_read',
      'heartbeat_send',
      'notifications_send',
      'dokploy_read',
      'log_counts',
      'log_silence',
    ] as const;
    for (const taskKey of notSetUp) requestTask(database, { taskKey, machineId: null, actor: 'test' });
    const besideLoop: RunningTasks = new Map();
    await runDueTasks(database, settings, { signal, besideLoop });
    await Promise.all(besideLoop.values());
    expect(database.select().from(integrationState).all()).not.toEqual([]);
    expect(hoursOf()).toEqual([]);
    savePollRecord(database);
    // None of these services is set up.
    for (const taskKey of notSetUp)
      expect(hoursOf().find((one) => one.taskKey === taskKey)).toMatchObject({ runs: 1, lastState: 'skipped' });
    expect(
      database
        .select()
        .from(scheduleRun)
        .all()
        .filter(({ taskKey }) => taskKey === 'pulse_read'),
    ).toEqual([]);
  });

  it('is kept for 90 days', () => {
    const now = Date.now();
    add({ ago: 91 * day, now });
    add({ ago: 89 * day, now });
    removeOldRuns(database, now);
    expect(hoursOf()).toHaveLength(1);
  });
});

interface Added {
  taskKey?: TaskKey;
  ago?: number;
  now?: number;
  took?: number;
  state?: PollState;
}
function add({ taskKey = 'pulse_read', ago = 2 * hour, now = Date.now(), took = 100, state = 'succeeded' }: Added) {
  savePollHours(database, [describePollRun({ taskKey, startedAt: new Date(now - ago), duration: took, state })]);
}

describe('polls on the page', () => {
  const week = { view: 'tasks', period: 'week', perMachine: false, machine: null, work: null } as const;

  it('are in the table and in both rankings with the same sums', () => {
    for (const took of [100, 100, 100, 4000]) add({ took });
    add({ took: 9000, state: 'failed' });
    add({ ago: hour + minute, state: 'skipped' });
    const [row] = readDiagnostics(database, week);
    expect(row).toMatchObject({
      work: 'pulse_read',
      title: 'Read Pulse',
      runs: 6,
      failed: 1,
      totalTime: 13_300,
      waiting: null,
      lastState: 'skipped',
      isPoll: true,
    });
    expect(row?.duration?.slowest).toBe(9000);
    const { totals, typical, pollsCountedSince } = readWorkTimes(database, { period: 'week' });
    expect(totals).toMatchObject([
      { work: 'pulse_read', runs: 5, failedRuns: 1, succeededTime: 4300, failedTime: 9000 },
    ]);
    expect(typical).toMatchObject([{ work: 'pulse_read', runs: 4, isApproximate: true }]);
    expect(Math.abs((typical[0]?.median ?? 0) - 100)).toBeLessThanOrEqual(9);
    expect(pollsCountedSince).not.toBeNull();
  });

  it('follow the filters, and belong to Fleet itself', () => {
    const { addMachine } = prepareMachines(database);
    const { id } = addMachine({ name: 'atlas', lifecycle: 'active' });
    add({});
    add({ taskKey: 'tailscale_read' });
    const worksOf = (changed: object) => readDiagnostics(database, { ...week, ...changed }).map(({ work }) => work);
    expect(worksOf({}).toSorted()).toEqual(['pulse_read', 'tailscale_read']);
    expect(worksOf({ work: 'tailscale_read' })).toEqual(['tailscale_read']);
    expect(worksOf({ work: 'quick_check' })).toEqual([]);
    expect(worksOf({ machine: 'fleet' })).toHaveLength(2);
    expect(worksOf({ machine: id })).toEqual([]);
    expect(worksOf({ view: 'jobs' })).toEqual([]);
    expect(readDiagnostics(database, { ...week, perMachine: true })[0]?.machine?.name).toBe('Fleet itself');
  });

  it('take no place, so they do not count as running', () => {
    add({ took: hour });
    expect(readRunningAtOnce(database, { period: 'day' }).machines.highestRunning).toBe(0);
  });

  it('are drawn for each hour, and for longer parts of a longer period', () => {
    const now = noon + 30 * minute;
    vi.useFakeTimers({ toFake: ['Date'], now });
    add({ now: noon, ago: hour, took: 100 });
    add({ now: noon, ago: hour, took: 700, state: 'failed' });
    add({ now: noon, ago: 2 * hour, took: 300 });
    add({ now: noon, ago: 30 * hour, took: 300 });
    const ofDay = readPollPoints(database, { period: 'day', work: 'pulse_read' }, now);
    expect(ofDay.partMilliseconds).toBe(hour);
    expect(ofDay.parts).toMatchObject([
      { begin: noon - 2 * hour, end: noon - hour, runs: 1, failed: 0, slowestSucceeded: 300, slowestFailed: null },
      { begin: noon - hour, end: noon, runs: 2, failed: 1, slowestSucceeded: 100, slowestFailed: 700 },
    ]);
    const ofMonth = readPollPoints(database, { period: 'month', work: 'pulse_read' }, now);
    expect(ofMonth.partMilliseconds).toBe(2 * hour);
    expect(ofMonth.parts.map(({ runs }) => runs)).toEqual([1, 3]);
    expect(readPollPoints(database, { period: 'month', work: 'quick_check' }, now).parts).toEqual([]);
  });

  it('end their last hour now, and leave out hours that lie ahead after the clock was set back', () => {
    const now = noon + 6 * minute;
    vi.useFakeTimers({ toFake: ['Date'], now });
    add({ now, ago: -5 * hour, state: 'failed' });
    add({ now, ago: minute });
    expect(readPollPoints(database, { period: 'day', work: 'pulse_read' }, now).parts).toMatchObject([
      { begin: noon, end: now, runs: 1, failed: 0 },
    ]);
    expect(readDiagnostics(database, week)).toMatchObject([{ runs: 1, failed: 0, lastState: 'succeeded' }]);
  });

  it('say since when they are counted, unless that was in all of the period', () => {
    expect(findPollsCountedSince(database, 'day')).not.toBeNull();
    add({ ago: 3 * day });
    expect(findPollsCountedSince(database, 'day')).toBeNull();
    expect(findPollsCountedSince(database, 'week')).not.toBeNull();
  });
});
