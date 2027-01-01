import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { job, jobStep, scheduleRun } from '../../src/server/database/schema';
import { readDiagnostics } from '../../src/server/diagnostics/readDiagnostics';
import { countAtOnce, readRunningAtOnce } from '../../src/server/diagnostics/readRunningAtOnce';
import { mostPoints, readRunPoints } from '../../src/server/diagnostics/readRunPoints';
import { readWorkTimes } from '../../src/server/diagnostics/readWorkTimes';
import { readTimeAxis } from '../../src/server/diagnostics/timeAxis';
import { interruptedNote } from '../../src/server/jobs/claimJob';
import { followSavedTimezone, saveTimezone } from '../../src/server/timezone';
import { saveWorkLimits } from '../../src/server/workLimits';
import { makeDurationScale, makeLogarithmicScale, makeScale } from '../../src/components/common/chartScale';
import { fleetTaskKeys, jobTitles, machineTaskKeys, taskDefinitions, type RunTimings } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;

let database: Database;
let atlas: string;
let boreas: string;
let now: number;
beforeEach(async () => {
  now = Date.now();
  database = await createDatabase();
  const { addMachine } = prepareMachines(database);
  [atlas, boreas] = ['atlas', 'boreas'].map((name) => addMachine({ name, lifecycle: 'active' }).id) as [string, string];
});

interface Run {
  taskKey?: string;
  machineId?: string | null;
  ago?: number;
  took?: number | null;
  result?: 'running' | 'succeeded' | 'failed' | 'skipped';
  timings?: RunTimings;
}
function addRun({
  taskKey = 'full_check',
  machineId = atlas,
  ago = hour,
  took = second,
  result = 'succeeded',
  timings = { waited: 0 },
}: Run = {}) {
  const startedAt = new Date(now - ago);
  const finishedAt = took === null ? null : new Date(now - ago + took);
  const dueAt = new Date(now - ago - (timings.waited ?? 0));
  database.insert(scheduleRun).values({ taskKey, machineId, dueAt, startedAt, finishedAt, result, timings }).run();
}

interface Work {
  type?: string;
  ago?: number;
  waited?: number | null;
  took?: number | null;
  status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  hasPaused?: boolean;
}
function addJob({
  type = 'fix_check',
  ago = hour,
  waited = 0,
  took = minute,
  status = 'succeeded',
  hasPaused = false,
}: Work = {}) {
  const startedAt = now - ago;
  return database
    .insert(job)
    .values({
      type,
      status,
      createdAt: new Date(startedAt - (waited ?? 0)),
      parameters: hasPaused ? { notBefore: startedAt } : {},
      queuedAt: waited === null ? null : new Date(startedAt - waited),
      startedAt: new Date(startedAt),
      finishedAt: took === null ? null : new Date(startedAt + took),
    })
    .returning()
    .get().id;
}

describe('the total times', () => {
  it('rank a quick task that runs often before a slow one that runs once, with the failed time apart', () => {
    for (let index = 1; index <= 20; index += 1)
      addRun({ taskKey: 'quick_check', ago: index * hour, took: 30 * second });
    addRun({ taskKey: 'quick_check', took: 2 * minute, result: 'failed' });
    addRun({ taskKey: 'full_check', took: 5 * minute });
    addJob({ took: 3 * minute, status: 'failed' });
    const { totals, rest } = readWorkTimes(database, { period: 'day' });
    expect(totals).toEqual([
      {
        view: 'tasks',
        work: 'quick_check',
        title: taskDefinitions.quick_check.title,
        runs: 21,
        failedRuns: 1,
        succeededTime: 10 * minute,
        failedTime: 2 * minute,
      },
      expect.objectContaining({ work: 'full_check', runs: 1, succeededTime: 5 * minute, failedTime: 0 }),
      expect.objectContaining({
        view: 'jobs',
        work: 'fix_check',
        failedRuns: 1,
        succeededTime: 0,
        failedTime: 3 * minute,
      }),
    ]);
    expect(rest).toBeNull();
  });

  it('leave out what has no time of its own, and say which jobs pause', () => {
    addRun({ took: null, result: 'running' });
    addRun({ took: hour, result: 'skipped' });
    addJob({ type: 'fix_check', took: hour, status: 'cancelled' });
    addRun({ took: hour, result: 'failed', timings: { isCutOff: true } });
    addJob({ type: 'run_benchmark', took: 5 * hour, hasPaused: true });
    addJob({ type: 'restart_machine', took: minute });
    addJob({ type: 'restart_machine', took: 5 * hour, hasPaused: true });
    const times = readWorkTimes(database, { period: 'day' });
    expect(times.totals).toMatchObject([{ work: 'restart_machine', runs: 1, succeededTime: minute }]);
    expect(times.typical).toMatchObject([{ work: 'restart_machine', runs: 1, median: minute }]);
    expect(times.paused).toEqual([
      { title: jobTitles.restart_machine, runs: 1 },
      { title: jobTitles.run_benchmark, runs: 1 },
    ]);
  });

  it('add up what is after the tenth, with the same sums as the table', () => {
    const keys = [...fleetTaskKeys, ...machineTaskKeys].slice(0, 13);
    for (const [index, taskKey] of keys.entries()) {
      addRun({ taskKey, took: (index + 1) * minute, result: index === 1 ? 'failed' : 'succeeded' });
    }
    const { totals, rest, typical, fasterKinds } = readWorkTimes(database, { period: 'week' });
    expect(totals.map(({ work }) => work)).toEqual(keys.slice(3).toReversed());
    expect(rest).toEqual({
      kinds: 3,
      runs: 3,
      failedRuns: 1,
      succeededTime: 4 * minute,
      failedTime: 2 * minute,
    });
    expect(typical).toHaveLength(10);
    // The one that only failed has no typical run.
    expect(fasterKinds).toBe(2);
    const rows = readDiagnostics(database, {
      view: 'tasks',
      period: 'week',
      perMachine: false,
      machine: null,
      work: null,
    });
    for (const { work, succeededTime, failedTime } of totals) {
      expect(rows.find((row) => row.work === work)?.totalTime).toBe(succeededTime + failedTime);
    }
  });

  it.each([
    ['day', 1],
    ['week', 7],
    ['month', 30],
    ['quarter', 90],
  ] as const)('count a run that started in the last %s', (period, days) => {
    addRun({ ago: days * day - minute, took: 2 * minute });
    addRun({ ago: days * day + minute, took: 2 * minute });
    expect(readWorkTimes(database, { period }).totals).toMatchObject([{ runs: 1, succeededTime: 2 * minute }]);
  });

  it('are empty without runs', () => {
    expect(readWorkTimes(database, { period: 'day' })).toEqual({
      totals: [],
      rest: null,
      typical: [],
      fasterKinds: 0,
      paused: [],
      pollsCountedSince: expect.any(String) as string,
    });
  });

  it('have no total in the table for a job that always pauses', () => {
    addJob({ type: 'run_benchmark', hasPaused: true });
    addJob({ type: 'fix_check' });
    const rows = readDiagnostics(database, {
      view: 'jobs',
      period: 'day',
      perMachine: false,
      machine: null,
      work: null,
    });
    expect(rows.map(({ work, totalTime }) => [work, totalTime])).toEqual([
      ['fix_check', minute],
      ['run_benchmark', null],
    ]);
  });
});

describe('the typical runs', () => {
  it('rank by the median of those that succeeded, so that neither a stuck nor a failed run decides', () => {
    for (const took of [10, 11, 12, 13].map((count) => count * second)) addRun({ taskKey: 'full_check', took });
    for (const took of [2, 2, 3].map((count) => count * second)) addRun({ taskKey: 'quick_check', took });
    addRun({ taskKey: 'quick_check', took: 9 * hour });
    for (let index = 0; index < 9; index += 1) addRun({ taskKey: 'full_check', took: 1, result: 'failed' });
    expect(readWorkTimes(database, { period: 'day' }).typical).toMatchObject([
      { work: 'full_check', median: 11 * second, percentile95: 13 * second, runs: 4 },
      { work: 'quick_check', median: 2 * second, percentile95: 9 * hour, runs: 4 },
    ]);
  });

  it('put the one with the slower 95% first when the medians are equal, and then go by name', () => {
    for (const taskKey of ['quick_check', 'hardware_check', 'full_check']) {
      addRun({ taskKey, took: second });
      addRun({ taskKey, took: taskKey === 'quick_check' ? minute : second });
    }
    const { typical } = readWorkTimes(database, { period: 'day' });
    expect(typical.map(({ median }) => median)).toEqual([second, second, second]);
    expect(typical[0]?.work).toBe('quick_check');
    const titles = typical.slice(1).map(({ title }) => title);
    expect(titles).toEqual(titles.toSorted((first, next) => first.localeCompare(next)));
  });
});

describe('counting what runs at once', () => {
  const count = (spans: [number, number][], limit = 2) =>
    countAtOnce(
      { begins: spans.map(([begin]) => begin), ends: spans.map(([, end]) => end) },
      { since: 105, until: 140, part: 10, limit },
    );

  it('has the highest number of each part, also for what spans several', () => {
    expect(
      count([
        [112, 135],
        [114, 116],
        [115, 118],
        [131, 132],
      ]),
    ).toEqual({
      highestOfParts: [0, 3, 1, 2],
      // 23 + 2 + 3 + 1 of the spans, in parts of 5, 10, 10 and 10.
      meanOfParts: [0, 1.3, 1, 0.6],
      highest: 3,
      timeAtLimit: 4 + 1,
    });
  });

  it('does not count one that ends when the next begins, also at the edge of a part', () => {
    expect(
      count([
        [110, 120],
        [120, 130],
      ]),
    ).toMatchObject({ highestOfParts: [0, 1, 1, 0], highest: 1, timeAtLimit: 0 });
  });

  it('cuts off what is outside the period, and counts what spans all of it', () => {
    expect(
      count([
        [0, 1000],
        [90, 105],
        [90, 106],
        [140, 150],
      ]),
    ).toMatchObject({
      highestOfParts: [2, 1, 1, 1],
      highest: 2,
      timeAtLimit: 1,
    });
  });

  it('counts one without a length, also together with others at the same moment', () => {
    expect(
      count([
        [110, 120],
        [120, 120],
        [120, 120],
      ]).highestOfParts,
    ).toEqual([0, 1, 2, 0]);
  });

  it('is zero without anything', () => {
    expect(count([])).toMatchObject({ highestOfParts: [0, 0, 0, 0], meanOfParts: [0, 0, 0, 0], highest: 0 });
  });
});

describe('running at once', () => {
  const read = (period: 'day' | 'week' = 'day') => readRunningAtOnce(database, { period }, now);

  it('counts tasks on machines and jobs apart, against their own limits, and no tasks of Fleet itself', () => {
    saveWorkLimits(database, { machinesAtOnce: 2, jobsAtOnce: 3 }, 'owner@example.dev');
    addRun({ ago: 2 * hour, took: 10 * minute });
    addRun({ ago: 2 * hour - 5 * minute, took: 10 * minute, machineId: boreas });
    addRun({ taskKey: 'fleet_backup', machineId: null, ago: 2 * hour, took: hour });
    addJob({ ago: 2 * hour, took: 20 * minute });
    const { machines, jobs, limitsChanged } = read();
    expect(machines).toMatchObject({ limit: 2, highestRunning: 2 });
    expect(jobs).toMatchObject({ limit: 3, highestRunning: 1, timeAtLimit: 0 });
    expect(limitsChanged).not.toBeNull();
  });

  const changeLimitsAt = (moment: number) => {
    vi.useFakeTimers({ now: moment, toFake: ['Date'] });
    saveWorkLimits(database, { machinesAtOnce: 1, jobsAtOnce: 2 }, 'owner@example.dev');
    vi.useRealTimers();
  };

  it('judges a limit only since it was changed', () => {
    changeLimitsAt(now - hour);
    addRun({ ago: 2 * hour, took: 30 * minute });
    expect(read().machines).toMatchObject({ limit: 1, highestRunning: 1, timeAtLimit: 0 });
    addRun({ ago: 30 * minute, took: 15 * minute });
    expect(read().machines).toMatchObject({ timeAtLimit: 15 * minute, shareAtLimit: 0.25 });
  });

  it('says nothing about a change from before the period', () => {
    changeLimitsAt(now - 2 * day);
    addRun({ ago: 2 * hour, took: 30 * minute });
    expect(read()).toMatchObject({ limitsChanged: null, machines: { timeAtLimit: 30 * minute } });
  });

  it('counts a run that still goes on until now, and one that began before the period', () => {
    addRun({ ago: 30 * minute, took: null, result: 'running' });
    addRun({ ago: day + hour, took: 2 * hour, machineId: boreas });
    const { machines, parts } = read();
    expect(machines.running.at(-1)).toBe(1);
    expect(machines.running[0]).toBe(1);
    expect(parts[0]?.at).toBe(now - day);
    expect(machines.running).toHaveLength(parts.length);
  });

  it('counts one that was cut off only at its start, because its end is when Fleet started again', () => {
    addRun({ ago: 5 * hour, took: 4 * hour, result: 'failed', timings: { isCutOff: true } });
    const id = addJob({ ago: 5 * hour, took: 4 * hour, status: 'failed' });
    database
      .insert(jobStep)
      .values({ jobId: id, order: 0, key: 'fix_check', status: 'failed', error: interruptedNote })
      .run();
    const { machines, jobs } = read();
    for (const { running } of [machines, jobs]) expect(running.filter((count) => count === 1)).toHaveLength(1);
  });

  it('has only the waits for a free place, right before the start', () => {
    addRun({ ago: 2 * hour, timings: { waited: 20 * minute, waits: { limit: 10 * minute, job: 10 * minute } } });
    addRun({ ago: 4 * hour, timings: { waited: 20 * minute, waits: { window: 20 * minute } } });
    const { machines, parts } = read();
    expect(machines.highestWaiting).toBe(1);
    const waitingAt = parts.filter((_, index) => machines.waiting[index] === 1).map(({ at }) => at);
    expect(waitingAt[0]).toBeGreaterThan(now - 2 * hour - 15 * minute);
    expect(waitingAt[0]).toBeLessThanOrEqual(now - 2 * hour - 10 * minute);
    expect(waitingAt.at(-1)).toBeLessThan(now - 2 * hour);
  });

  it('has the jobs in the queue, also one that still waits and not one that waited for a second', () => {
    addJob({ ago: 2 * hour, waited: 900 });
    addJob({ ago: 3 * hour, waited: 30 * minute });
    database
      .insert(job)
      .values({ type: 'fix_check', queuedAt: new Date(now - 10 * minute) })
      .run();
    const { jobs } = read();
    expect(jobs.highestWaiting).toBe(1);
    expect(jobs.waiting.at(-1)).toBe(1);
  });

  it('leaves out jobs that paused, and the time before a job that waits to run again', () => {
    addJob({ type: 'update_machines', took: 3 * hour, ago: 4 * hour, hasPaused: true });
    expect(read().pausedJobs).toBe(1);
    const again = { type: 'fix_check', queuedAt: new Date(now - minute), startedAt: new Date(now - 9 * hour) };
    database.insert(job).values(again).run();
    expect(read().jobs).toMatchObject({ highestRunning: 0, highestWaiting: 1 });
  });

  it('knows nothing from before the first record, which is not zero', () => {
    addRun({ ago: 3 * hour, timings: {} });
    addRun({ ago: hour, timings: { waited: 0 } });
    const { machines, recordedSince, parts } = read();
    expect(recordedSince).not.toBeNull();
    expect(machines.running[0]).toBeNull();
    expect(machines.running.at(-1)).toBe(0);
    const firstKnown = machines.running.findIndex((count) => count !== null);
    expect(machines.shareAtLimit).toBe(0);
    expect(parts[firstKnown]?.at).toBeLessThanOrEqual(now - 3 * hour);
    expect(machines.waitingKnownSince).not.toBeNull();
    expect(machines.waiting[firstKnown]).toBeNull();
  });

  it('says that waiting was not recorded for jobs of an older version', () => {
    addJob({ waited: null });
    expect(read().jobs.waiting.every((count) => count === null)).toBe(true);
    addJob({ ago: 10 * minute, waited: 5 * minute });
    const { waiting, waitingKnownSince } = read().jobs;
    expect(waiting.at(-1)).toBe(0);
    expect(waitingKnownSince).not.toBeNull();
  });

  it('has nothing for a Fleet without any work', () => {
    const { machines, recordedSince } = read('week');
    expect(machines.running.every((count) => count === null)).toBe(true);
    expect(recordedSince).toBeNull();
  });
});

describe('the runs of one row', () => {
  const request = { view: 'tasks', period: 'day', machine: null, work: 'full_check', step: null } as const;

  it('are points with their waits, and only those that ended by themselves have a duration', () => {
    addRun({ ago: 3 * hour, took: 2000, timings: { waited: 5000 } });
    addRun({ ago: 2 * hour, took: 9000, result: 'failed', machineId: boreas });
    addRun({ ago: hour, took: 1000, result: 'skipped' });
    addRun({ ago: hour, taskKey: 'quick_check' });
    addRun({ ago: 2 * day });
    const { points, waits, measured, failed, partMilliseconds } = readRunPoints(database, request, now);
    expect(points).toMatchObject([
      { at: now - 3 * hour, duration: 2000, hasFailed: false, machineName: 'atlas' },
      { at: now - 2 * hour, duration: 9000, hasFailed: true, machineName: 'boreas' },
    ]);
    expect(waits.map(({ waited }) => waited)).toEqual([5000, 0, 0]);
    expect([measured, failed, partMilliseconds]).toEqual([2, 1, null]);
  });

  it('are cut to the slowest, the slowest failed one and the longest wait of each part when there are too many', () => {
    const began = Math.floor((now - 2 * hour) / (5 * minute)) * 5 * minute;
    for (let index = 0; index <= mostPoints; index += 1) {
      const isFailed = index === 7 || index === 8;
      addRun({
        ago: now - began - index,
        took: isFailed ? index : 1000 + index,
        result: isFailed ? 'failed' : 'succeeded',
        timings: { waited: index === 3 ? 60_000 : 10 },
      });
    }
    const { points, waits, measured, failed, partMilliseconds } = readRunPoints(database, request, now);
    expect(points.map(({ duration, hasFailed }) => [duration, hasFailed])).toEqual([
      [8, true],
      [1000 + mostPoints, false],
    ]);
    expect(waits.map(({ waited }) => waited)).toEqual([60_000]);
    expect([measured, failed, partMilliseconds]).toEqual([mostPoints + 1, 2, 5 * minute]);
  });

  it('are those of a step, and say that a job with pauses has them in its time', () => {
    const id = addJob({ type: 'point_name', hasPaused: true });
    const times = { startedAt: new Date(now - hour), finishedAt: new Date(now - hour + 4000) };
    database
      .insert(jobStep)
      .values({ jobId: id, order: 0, key: 'change_records', status: 'succeeded', ...times })
      .run();
    database
      .insert(jobStep)
      .values({ jobId: id, order: 1, key: 'wait_for_dns', status: 'succeeded', ...times })
      .run();
    const read = (step: string) =>
      readRunPoints(database, { ...request, view: 'steps', work: 'point_name', step }, now);
    expect(read('change_records')).toMatchObject({ points: [{ duration: 4000 }], waits: [], hasPauses: false });
    expect(read('wait_for_dns').hasPauses).toBe(true);
  });

  it('are none for an empty period', () => {
    expect(readRunPoints(database, request, now)).toMatchObject({ points: [], waits: [], measured: 0, failed: 0 });
  });
});

describe('the axes', () => {
  it('have marks at round times of the timezone that the owner chose', () => {
    vi.stubEnv('FLEET_TIMEZONE', 'America/Chicago');
    followSavedTimezone(database);
    saveTimezone(database, 'Asia/Tokyo', 'owner@example.dev');
    const until = Date.parse('2027-01-15T12:30:00Z');
    const { ticks, since } = readTimeAxis('day', until);
    expect(since).toBe(until - day);
    expect(ticks.map(({ label }) => label)).toEqual([
      'Jan 15',
      '3 AM',
      '6 AM',
      '9 AM',
      '12 PM',
      '3 PM',
      '6 PM',
      '9 PM',
    ]);
    expect(ticks.find(({ label }) => label === 'Jan 15')?.at).toBe(Date.parse('2027-01-14T15:00:00Z'));
    expect(readTimeAxis('quarter', until).ticks.length).toBeLessThanOrEqual(7);
    vi.unstubAllEnvs();
  });

  it('go from zero to a round number in a unit that suits the longest duration', () => {
    expect(makeScale(3, { isWhole: true }).ticks.map(({ label }) => label)).toEqual(['0', '1', '2', '3']);
    expect(makeScale(23).ticks.map(({ value }) => value)).toEqual([0, 10, 20, 30]);
    expect(makeDurationScale(7 * second)).toMatchObject({ unit: 'seconds', top: 8 * second });
    expect(makeDurationScale(3 * hour).ticks.at(-1)).toEqual({ value: 3 * hour, label: '3' });
    expect(makeDurationScale(0)).toMatchObject({ unit: 'milliseconds', top: 1 });
  });

  it('show durations of every size on a logarithmic one', () => {
    const { ticks, place } = makeLogarithmicScale(2 * second, 5 * hour);
    expect(ticks.map(({ label }) => label)).toEqual(['1 s', '10 s', '1 min', '10 min', '1 h', '10 h']);
    expect(place(second)).toBe(0);
    expect(place(10 * hour)).toBe(1);
    expect(place(2 * second)).toBeGreaterThan(0.05);
    expect(makeLogarithmicScale(0, 0).place(0)).toBe(0);
  });
});
