import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { desc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveBenchmarkChoice, saveBenchmarkSettings } from '../../src/server/benchmarks/benchmarkSettings';
import {
  compareMetric,
  findSlowResults,
  listMetrics,
  needsRepetition,
  type ComparedRun,
} from '../../src/server/benchmarks/compareRuns';
import { findBenchmarkProblem, planNetwork } from '../../src/server/benchmarks/findBenchmarkProblem';
import { findBenchmarkJob, queueAfterSetup, startBenchmark } from '../../src/server/benchmarks/queueBenchmark';
import { readBenchmarks } from '../../src/server/benchmarks/readBenchmarks';
import { readDailySteal, saveCpuTime } from '../../src/server/benchmarks/steal';
import type { Database } from '../../src/server/database/connection';
import {
  benchmarkRun,
  checkResult,
  job,
  jobStep,
  machine,
  schedule,
  sshAccess,
  trafficPeriod,
} from '../../src/server/database/schema';
import { cancelJob, startRestart } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { jobParametersSchema } from '../../src/server/jobs/jobParameters';
import { addMissingSchedules, readSchedule } from '../../src/server/schedules/schedules';
import { findNextRun, spreadOf } from '../../src/server/schedules/timing';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import {
  benchmarkAnswerSchema,
  benchmarkPlaceSchema,
  benchmarkSettingsSchema,
  firstBenchmarkSettings,
  leastDiskSeconds,
  limitInBytes,
  networkProblemLabels,
  type BenchmarkAnswer,
} from '../../src/shared';
import { toNumber } from '../../src/components/common/numberFields';
import { readCheck, readLook, startScript } from '../../src/worker/benchmarks/onMachine';
import { queueBenchmarkTask } from '../../src/worker/benchmarks/queueBenchmarkTask';
import { readCpuTime } from '../../src/worker/benchmarks/readSteal';
import { cleanUp } from '../../src/worker/cleanUp';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { addTailscaleReading, createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const millisecondsBetweenLooks = 5000;
/** What happens right before each look at the machine, one after the other. */
const beforeLooks = vi.hoisted(() => [] as ((signal?: AbortSignal) => unknown)[]);

// The looks at the machine are seconds apart, which no test has to wait for.
vi.mock('node:timers/promises', () => ({
  setTimeout: async (milliseconds: number, value: unknown, { signal }: { signal?: AbortSignal } = {}) => {
    if (milliseconds === millisecondsBetweenLooks) await beforeLooks.shift()?.(signal);
    signal?.throwIfAborted();
    vi.setSystemTime(Date.now() + 5000);
    return new Promise((resolve) => {
      setImmediate(() => resolve(value));
    });
  },
}));

const actor = 'owner@example.dev';
const day = 86_400_000;
const signal = new AbortController().signal;

const mixedOf = (operations: number, seconds = 10) =>
  (['4k', '64k', '512k', '1m'] as const).map((blockSize) => ({
    blockSize,
    readOperations: operations,
    writeOperations: operations,
    readMegabytes: 2,
    writeMegabytes: 2,
    seconds,
  }));

const answer = (speed = 400, added: Partial<BenchmarkAnswer> = {}): BenchmarkAnswer => ({
  testVersion: '1',
  toolVersions: { fio: '3.36', iperf3: '3.16', openssl: '3.0.13' },
  loadBefore: 0.1,
  stealPercent: 1.5,
  cpu: { oneThread: speed, allThreads: 1500, threads: 4, settings: 'speed -seconds 5' },
  disk: {
    mixed: mixedOf(500),
    settings: '--size=2G',
  },
  latency: { half: 0.1, most: 0.5, settings: '--iodepth=1' },
  network: null,
  ...added,
});

const runOn = (dayNumber: number, speed: number, added: Partial<BenchmarkAnswer> = {}): ComparedRun => {
  const { testVersion, toolVersions, loadBefore: _, stealPercent: _steal, ...measured } = answer(speed, added);
  return {
    startedAt: new Date(dayNumber * day),
    testVersion,
    toolVersions: toolVersions as Record<string, string>,
    results: { ...measured, networkNote: null, dailyStealPercent: null },
  };
};
const metricOf = (wanted: string) => {
  const metric = listMetrics([]).find(({ key }) => key === wanted);
  if (!metric) throw new Error(`There is no ${wanted}`);
  return metric;
};
const cpu = metricOf('cpu_oneThread');
const normal = [runOn(0, 400), runOn(30, 500), runOn(60, 410)];

describe('the comparison with the first runs', () => {
  it('takes the middle one of the first three as the usual speed', () => {
    expect(compareMetric(normal.slice(0, 2), cpu).baseline).toBeNull();
    expect(compareMetric([...normal, runOn(90, 900)], cpu).baseline).toBe(410);
  });

  it('warns only when it was slow twice, a week or more apart', () => {
    const first = [...normal, runOn(90, 300)];
    expect([findSlowResults(first), needsRepetition(first)]).toEqual([[], true]);
    const nextDay = [...first, runOn(91, 300)];
    expect([findSlowResults(nextDay), needsRepetition(nextDay)]).toEqual([[], false]);
    expect(findSlowResults([...nextDay, runOn(97, 290)])).toMatchObject([
      { key: 'cpu_oneThread', value: 290, baseline: 410, since: new Date(90 * day) },
    ]);
    expect(findSlowResults([...nextDay, runOn(92, 400), runOn(120, 300)])).toEqual([]);
  });

  it('needs more than 25%, and knows that a longer response time is worse', () => {
    expect(needsRepetition([...normal, runOn(90, 308)])).toBe(false);
    const slowDisk = { latency: { half: 0.2, most: 0.5, settings: '--iodepth=1' } };
    expect(findSlowResults([...normal, runOn(90, 400, slowDisk), runOn(120, 400, slowDisk)])).toMatchObject([
      { key: 'latency_half' },
    ]);
  });

  it('begins again when the test or the program changes, and only for what that program measures', () => {
    const toolVersions = { fio: '3.36', iperf3: '3.16', openssl: '4.0.0' };
    const runs = [...normal, runOn(90, 200, { toolVersions }), runOn(120, 200, { toolVersions })];
    expect(findSlowResults(runs)).toEqual([]);
    expect(compareMetric(runs, cpu)).toMatchObject({ baseline: null });
    expect(compareMetric(runs, cpu).points.map(({ isNewBaseline }) => isNewBaseline)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
    const disk = metricOf('disk_4k');
    expect(compareMetric(runs, disk).points.some(({ isNewBaseline }) => isNewBaseline)).toBe(false);
  });

  it('begins again for all threads together when their number changes', () => {
    const cpuWith = (threads: number, allThreads: number) => ({
      cpu: { oneThread: 400, allThreads, threads, settings: 'speed' },
    });
    const runs = [0, 30, 60].map((at) => runOn(at, 400, cpuWith(4, 1500)));
    const smaller = [90, 120].map((at) => runOn(at, 400, cpuWith(2, 750)));
    expect(findSlowResults([...runs, ...smaller])).toEqual([]);
    expect(findSlowResults([...runs, ...[90, 120].map((at) => runOn(at, 400, cpuWith(4, 750)))])).toHaveLength(1);
  });

  it('takes a value that is missing neither for slow nor for fast', () => {
    const missing = { cpu: { oneThread: null, allThreads: 1500, threads: 4, settings: 'speed -seconds 5' } };
    const runs = [...normal, runOn(90, 300), runOn(100, 0, missing), runOn(110, 300)];
    expect(findSlowResults(runs)).toHaveLength(1);
  });

  it('shows a disk test that was too short, and neither judges it nor takes it for the usual speed', () => {
    const disk = (operations: number, seconds: number) => ({
      disk: { mixed: mixedOf(operations, seconds), settings: '--size=2G' },
    });
    const metric = metricOf('disk_512k');
    const fast = [0, 30, 60, 90, 120].map((at) => runOn(at, 400, disk(at > 60 ? 3000 : 9000, 0.5)));
    expect([findSlowResults(fast), needsRepetition(fast)]).toEqual([[], false]);
    expect(compareMetric(fast, metric)).toMatchObject({ baseline: null });
    expect(compareMetric(fast, metric).points.every(({ isTooShort }) => isTooShort)).toBe(true);
    const slow = [0, 30, 60, 90, 120].map((at) => runOn(at, 400, disk(at > 60 ? 300 : 900, leastDiskSeconds)));
    expect(findSlowResults(slow)).toHaveLength(4);
  });

  it('gives the reason in place of a speed of the network, also for a test that was too short', () => {
    const place = { name: 'London', host: 'speed.example.dev', responseMilliseconds: 100 };
    const run = runOn(0, 400, {
      network: {
        places: [
          { ...place, out: { speed: 900, seconds: 1, port: 5201 }, in: null, problems: { out: null, in: 'limit' } },
        ],
        limitBytes: 1,
        usedBytes: 1,
        problem: null,
        settings: '',
      },
    });
    const ofNetwork = listMetrics([run]).filter(({ isJudged }) => !isJudged);
    expect(ofNetwork.map((metric) => metric.read(run.results))).toEqual([null, null, 100]);
    expect(ofNetwork.slice(0, 2).map((metric) => metric.explain?.(run.results))).toEqual([
      'Too short to rate: 1 s',
      networkProblemLabels.limit,
    ]);
  });

  it('never warns about the network', () => {
    const network = (speed: number): Partial<BenchmarkAnswer> => ({
      network: {
        places: [
          {
            name: 'London',
            host: 'speed.example.dev',
            out: { speed, seconds: 10, port: 5201 },
            in: null,
            responseMilliseconds: 100,
            problems: { out: null, in: 'unavailable' },
          },
        ],
        limitBytes: 1,
        usedBytes: 1,
        problem: null,
        settings: '',
      },
    });
    const runs = [0, 30, 60, 90, 120].map((at) => runOn(at, 400, network(at > 60 ? 1 : 900)));
    expect([findSlowResults(runs), needsRepetition(runs)]).toEqual([[], false]);
    expect(listMetrics(runs).filter(({ isJudged }) => !isJudged)).toHaveLength(3);
  });
});

describe('the settings', () => {
  it('take only names of hosts, which reach a command on the machine', () => {
    const place = { name: 'London', host: 'speed.example.dev', firstPort: 1, lastPort: 2 };
    expect(benchmarkPlaceSchema.safeParse(place).success).toBe(true);
    for (const host of [
      '--server',
      '-s.example.dev',
      'a b.dev',
      'a.dev;id',
      '$(id).dev',
      "a'.dev",
      'a.dev\nEND_OF_PLAN\nid',
      'localhost',
      '192.0.2.1',
      '',
    ]) {
      expect([host, benchmarkPlaceSchema.safeParse({ ...place, host }).success]).toEqual([host, false]);
    }
    expect(benchmarkPlaceSchema.safeParse({ ...place, firstPort: 3 }).success).toBe(false);
  });

  it('refuse what nobody means, in words of Fleet', () => {
    expect(['1e2', '0x10', ' ', '1_0', '5201'].map(toNumber)).toEqual([NaN, NaN, NaN, NaN, 5201]);
    const place = { name: 'London', host: `${'a'.repeat(63)}.dev`, firstPort: 1, lastPort: 2 };
    expect(benchmarkPlaceSchema.safeParse(place).success).toBe(true);
    const messageOf = (changed: object) =>
      benchmarkPlaceSchema.safeParse({ ...place, ...changed }).error?.issues[0]?.message;
    expect(messageOf({ host: `${'a'.repeat(64)}.dev` })).toBe('Enter a hostname, such as speed.example.dev');
    expect(messageOf({ host: `speed.${'a'.repeat(64)}` })).toBe('Enter a hostname, such as speed.example.dev');
    for (const firstPort of [NaN, 0, 1.5, 70_000]) {
      expect(messageOf({ firstPort })).toBe('Enter a port from 1 to 65535');
    }
    expect(messageOf({ name: 'x'.repeat(200) })).toMatch(/^Enter at most/);
  });

  it('limit a run to 10 GB or 1% of the allowance', () => {
    expect(limitInBytes(firstBenchmarkSettings, null)).toBe(10e9);
    expect(limitInBytes(firstBenchmarkSettings, 20)).toBe(10e9);
    expect(limitInBytes(firstBenchmarkSettings, 0.5)).toBe(5e9);
    expect(benchmarkSettingsSchema.safeParse({ ...firstBenchmarkSettings, limitGigabytes: 0 }).success).toBe(false);
    const [place] = firstBenchmarkSettings.places;
    expect(benchmarkSettingsSchema.safeParse({ limitGigabytes: 1, places: [place, place] }).success).toBe(false);
  });
});

describe('what a machine answers', () => {
  it('is refused when it is out of bounds', () => {
    const good = answer();
    expect(benchmarkAnswerSchema.safeParse(good).success).toBe(true);
    for (const bad of [
      { ...good, stealPercent: -1 },
      { ...good, loadBefore: Infinity },
      { ...good, testVersion: '<b>' },
      { ...good, toolVersions: { ...good.toolVersions, fio: 'x'.repeat(100) } },
      { ...good, cpu: { ...good.cpu, oneThread: 1e300 } },
      { ...good, disk: { ...good.disk, settings: 'x'.repeat(1000) } },
    ]) {
      expect(benchmarkAnswerSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('is found after a greeting, and nothing else counts', () => {
    expect(readCheck('Welcome\nstate=inactive\nmissing=fio\n{"obstacle":null}\n')).toEqual({
      obstacle: null,
      isBusy: false,
      isToolMissing: true,
    });
    expect(readCheck('state=inactive\nTraceback')).toBeNull();
    expect(readLook('state=active\nsystem=running\n{"lines":[],"skipped":null,"result":null}\n\n')).toMatchObject({
      isRunning: true,
    });
    expect(readLook('state=active\nsystem=running\n\n')).toEqual({
      isRunning: true,
      isStopping: false,
      bootId: null,
      state: null,
      isDamaged: false,
    });
    expect(readLook('state=inactive\nsystem=stopping\n\n')).toMatchObject({ isRunning: false, isStopping: true });
    // systemd does not answer at the very end of a shutdown.
    for (const silent of ['state=\nsystem=', 'state=inactive\nsystem=', 'state=inactive\nsystem=unknown']) {
      expect(readLook(`${silent}\n\n`)).toBeNull();
    }
    expect(readLook('state=active\nsystem=running\n{"lines":5}\n')).toMatchObject({ state: null, isDamaged: true });
    expect(readLook('nothing')).toBeNull();
  });

  it('gives the steal of a whole day from two readings', async () => {
    const database = await createDatabase();
    const { id } = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active' });
    const read = (steal: number, idle: number, startedAt = 5) => {
      const time = readCpuTime(`cpu  10 0 10 ${idle} 0 0 0 ${steal} 99 0\nbtime ${startedAt}\n`);
      if (!time) throw new Error('The counters could not be read');
      return time;
    };
    expect(read(5, 75)).toEqual({ total: 100, steal: 5, startedAt: 5 });
    expect(readCpuTime('cpu  1 2\nbtime 5')).toBeUndefined();
    expect(readCpuTime('cpu  1 2 3 4 5 6 7 x\nbtime 5')).toBeUndefined();
    const save = (time: ReturnType<typeof read>, at: number) =>
      database.transaction((transaction) => saveCpuTime(transaction, id, time, new Date(at)));
    save(read(0, 80), 0);
    expect(readDailySteal(database, id, new Date(1))).toBeNull();
    save(read(20, 160), day);
    expect(readDailySteal(database, id, new Date(day))).toBe(20);
    // After a restart the counters begin again.
    save(read(1, 1, 6), 2 * day);
    expect(readDailySteal(database, id, new Date(2 * day))).toBeNull();
  });
});

/** Tells the scripts of Fleet apart by what is in them. */
const fakeSsh = `for command; do :; done
input=$(cat)
if [ -e "$here/cut" ]; then echo 'Connection timed out' >&2; exit 255; fi
case "$input" in
  *'systemd-run --quiet'*) printf '%s' "$input" > "$here/started"; cat "$here/boot"; echo state=started ;;
  *'- check <<'*) echo state=inactive; cat "$here/check" ;;
  *'touch -c'*) cat "$here/boot"; echo state=$(cat "$here/unit"); echo system=$(cat "$here/system"); cat "$here/state.json" ;;
  *'systemctl stop'*) touch "$here/stopped"; echo state=gone ;;
esac`;

describe('a run', () => {
  let database: Database;
  let settings: WorkerSettings;
  let fakes: string;
  let machines: ReturnType<typeof prepareMachines>;
  let machineId: string;
  const write = (name: string, text = '') => writeFileSync(join(fakes, name), text);
  const has = (name: string) => existsSync(join(fakes, name));
  const says = (state: object) =>
    write('state.json', JSON.stringify({ lines: [], skipped: null, result: null, ...state }));

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(Date.UTC(2026, 11, 30, 12)) });
    database = await createDatabase();
    fakes = createTemporaryDirectory();
    mkdirSync(join(fakes, 'data'));
    settings = parseWorkerSettings({
      FLEET_DATA_DIRECTORY: join(fakes, 'data'),
      FLEET_SECRET_KEY: 'a'.repeat(64),
      FLEET_ADMIN_USER: 'alex',
      FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex@example.dev"]',
    });
    await makeMissingFleetKeys(database, settings);
    addMissingSchedules(database);
    machines = prepareMachines(database);
    machineId = add('atlas');
    write('ssh', `#!/bin/sh\nhere='${fakes}'\n${fakeSsh}\n`);
    chmodSync(join(fakes, 'ssh'), 0o755);
    write('check', '{"obstacle":null}\n');
    write('unit', 'active');
    write('boot');
    write('system', 'running');
    beforeLooks.length = 0;
    says({ result: answer() });
    vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function add(name: string, values: Partial<typeof machine.$inferInsert> = {}) {
    const { id } = machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage', ...values });
    const wayIn = { host: '100.64.0.9', port: 5822, username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
    database
      .insert(sshAccess)
      .values({ machineId: id, method: 'fleet_key', status: 'working', ...wayIn })
      .run();
    addTailscaleReading(database, id);
    return id;
  }
  const start = (id = machineId) => startBenchmark(database, id, { actor, settings });
  const claim = () => claimJob(database, Object.keys(jobDefinitions));
  function claimNow() {
    const claimed = claim();
    if (!claimed) throw new Error('No job is ready');
    return claimed;
  }
  async function work(stopping = signal) {
    const claimed = claimNow();
    await runJob(claimed, { database, settings, definitions: jobDefinitions, stopping });
    return database.select().from(jobStep).where(eq(jobStep.jobId, claimed.id)).get();
  }
  const seesProgress = () => undefined;
  const runs = () => database.select().from(benchmarkRun).orderBy(desc(benchmarkRun.startedAt)).all();
  async function measure(speed: number, daysLater: number) {
    vi.setSystemTime(Date.now() + daysLater * day);
    says({ result: answer(speed) });
    start();
    await work();
  }
  const findings = () =>
    database
      .select()
      .from(checkResult)
      .where(eq(checkResult.checkKey, 'benchmark_results'))
      .all()
      .flatMap(({ differences }) => differences ?? []);

  it('saves the results with the machine as it was, and leaves nothing running', async () => {
    database.update(machine).set({ productName: 'Small plan', priceCents: 500, termMonths: 1 }).run();
    start();
    expect(await work()).toMatchObject({ status: 'succeeded' });
    expect(runs()).toMatchObject([
      {
        status: 'ok',
        trigger: 'manual',
        testVersion: '1',
        machineThen: { productName: 'Small plan', priceCents: 500 },
      },
    ]);
    expect(has('stopped')).toBe(true);
    // Retired, and with another plan since then.
    database.update(machine).set({ lifecycle: 'retired', productName: 'Big plan', priceCents: 9900 }).run();
    const page = readBenchmarks(database, machineId, settings);
    expect(page).toMatchObject({
      problem: 'This machine is retired',
      runs: [{ state: 'ok', price: '$5.00 for 1 month' }],
    });
    expect(page?.runs[0]?.plan).toContain('Small plan');
    expect(page?.metrics.map(({ key }) => key)).toContain('cpu_oneThread');
  });

  it('is skipped with the reason of the machine, before or right at the start', async () => {
    write('check', '{"obstacle":"The machine is busy: load 9"}\n');
    start();
    expect(await work()).toMatchObject({ status: 'skipped', error: 'The machine is busy: load 9' });
    expect(has('started')).toBe(false);
    write('check', '{"obstacle":null}\n');
    vi.setSystemTime(Date.now() + 1000);
    says({ skipped: 'A backup is running on the machine (restic)' });
    start();
    expect(await work()).toMatchObject({ status: 'skipped' });
    expect(has('stopped')).toBe(true);
    expect(runs().map(({ status, skipReason }) => [status, skipReason])).toEqual([
      ['skipped', 'A backup is running on the machine (restic)'],
      ['skipped', 'The machine is busy: load 9'],
    ]);
  });

  it('warns after the second slow run and not after the first, which is repeated the next day', async () => {
    for (const speed of [400, 410, 420]) await measure(speed, 30);
    await measure(250, 30);
    expect(findings()).toEqual([]);
    const repetition = findBenchmarkJob(database, machineId);
    const { notBefore = 0 } = jobParametersSchema.parse(repetition?.parameters);
    expect(new Date(notBefore).getUTCHours()).toBeGreaterThanOrEqual(8);
    expect(new Date(notBefore).getUTCHours()).toBeLessThan(11);
    expect(notBefore - Date.now()).toBeLessThan(1.5 * day);
    vi.setSystemTime(notBefore);
    await work();
    expect(findings()).toEqual([]);
    expect(runs()[0]).toMatchObject({ trigger: 'schedule', status: 'ok' });
    await measure(250, 30);
    expect(findings()).toMatchObject([{ severity: 'warning', id: 'benchmark|cpu_oneThread' }]);
    expect(findings()[0]?.meaning).toContain('steal');
    await measure(400, 30);
    expect(findings()).toEqual([]);
  });

  it('waits for one on another machine, and gives up when its time is over', async () => {
    start();
    const first = claimNow();
    database
      .insert(benchmarkRun)
      .values({ machineId, startedAt: new Date(), trigger: 'manual', testVersion: '1', machineThen: {} as never })
      .run();
    const other = add('basil');
    start(other);
    expect(await work()).toMatchObject({
      status: 'pending',
      error: expect.stringMatching(/the benchmark of atlas\. .* rarely up to 20/) as string,
    });
    expect(has('started')).toBe(false);
    expect(first.machineId).toBe(machineId);
    vi.setSystemTime(Date.now() + 4 * 3_600_000);
    expect(await work()).toMatchObject({
      status: 'skipped',
      error: expect.stringContaining('Its time ran out') as string,
    });
    // The owner asked for it, and can do so again.
    expect(findBenchmarkJob(database, other)).toBeUndefined();
  });

  it('comes the next night when its turn on the schedule did not come', async () => {
    saveBenchmarkChoice(database, { machineId, key: 'network', isOn: true }, actor);
    vi.setSystemTime(new Date(Date.UTC(2027, 5, 1, 9)));
    expect(await queueBenchmarkTask({ database, settings, signal, machineId })).toBeUndefined();
    vi.setSystemTime(new Date(Date.UTC(2027, 5, 1, 12)));
    expect(await work()).toMatchObject({ status: 'skipped' });
    const { notBefore = 0 } = jobParametersSchema.parse(findBenchmarkJob(database, machineId)?.parameters);
    expect(new Date(notBefore).toISOString().slice(0, 10)).toBe(
      new Date(Date.UTC(2027, 5, 2)).toISOString().slice(0, 10),
    );
    vi.setSystemTime(notBefore);
    expect(await work()).toMatchObject({ status: 'succeeded' });
    expect(readFileSync(join(fakes, 'started'), 'utf8')).toContain('"limitBytes"');
  });

  it('names the restart of the machine as the reason', async () => {
    const boot = (digit: string) => write('boot', `boot=${digit.repeat(8)}-0000-4000-8000-000000000000\n`);
    boot('a');
    says({ lines: ['Writing the test file of 2 GB'] });
    start();
    beforeLooks.push(seesProgress, () => {
      boot('b');
      says({});
      write('unit', 'inactive');
    });
    expect(await work()).toMatchObject({ status: 'failed', error: expect.stringContaining('restarted') as string });
  });

  it('names the restart also when it looks while the machine still shuts down', async () => {
    write('boot', `boot=${'a'.repeat(8)}-0000-4000-8000-000000000000\n`);
    says({ lines: ['Writing the test file of 2 GB'] });
    start();
    beforeLooks.push(
      seesProgress,
      () => {
        says({});
        write('unit');
        write('system');
      },
      () => {
        write('unit', 'inactive');
        write('system', 'stopping');
      },
    );
    expect(await work()).toMatchObject({ status: 'failed', error: expect.stringContaining('restarted') as string });
    expect(beforeLooks).toEqual([]);
  });

  it('fails when a part has no result, names it, and keeps the others', async () => {
    const mixed = mixedOf(500).filter(({ blockSize }) => blockSize !== '64k');
    says({ result: answer(400, { disk: { mixed, settings: '--size=2G' } }) });
    start();
    expect(await work()).toMatchObject({ status: 'failed', error: expect.stringContaining('64 KB') as string });
    expect(runs()).toMatchObject([{ status: 'failed', skipReason: expect.stringContaining('64 KB') as string }]);
    const page = readBenchmarks(database, machineId, settings);
    expect(page?.runs).toMatchObject([{ state: 'failed', hasResults: true }]);
    const keys = page?.metrics.map(({ key }) => key);
    expect([keys?.includes('disk_4k'), keys?.includes('disk_64k')]).toEqual([true, false]);
    // It has ended on the machine, so nobody waits for it.
    says({ result: answer() });
    start(add('basil'));
    expect(await work()).toMatchObject({ status: 'succeeded' });
  });

  it('keeps others waiting after one that failed, because the machine may still end it', async () => {
    write('unit', 'inactive');
    says({});
    start();
    expect(await work()).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('without a result') as string,
    });
    expect(runs()).toMatchObject([
      { status: 'failed', skipReason: expect.stringContaining('without a result') as string },
    ]);
    start(add('basil'));
    expect(await work()).toMatchObject({ status: 'pending' });
  });

  it('is stopped on the machine after a cancel and when the worker stops', async () => {
    says({ lines: ['Writing the test file of 2 GB'] });
    const stopping = new AbortController();
    start();
    beforeLooks.push(seesProgress, () => stopping.abort());
    expect(await work(stopping.signal)).toMatchObject({ status: 'failed' });
    expect(has('stopped')).toBe(true);
    expect(runs()).toMatchObject([{ status: 'failed' }]);

    vi.setSystemTime(Date.now() + day);
    const { jobId } = start() as { jobId: string };
    beforeLooks.push(seesProgress, async (ofJob) => {
      cancelJob(database, jobId, { actor, settings });
      // The worker looks for that on its own clock.
      await new Promise((resolve) => {
        ofJob?.addEventListener('abort', resolve);
      });
    });
    expect(await work()).toMatchObject({ status: 'failed', error: 'Cancelled while this step was running' });
    expect(runs().map(({ status }) => status)).toEqual(['failed', 'failed']);
  });

  it('is ended in the database when a worker was killed in the middle', () => {
    start();
    const claimed = claimNow();
    database
      .insert(benchmarkRun)
      .values({
        id: 'e62a2a4a-f883-43a3-8585-cf4488c2d3b1',
        machineId,
        startedAt: new Date(),
        trigger: 'manual',
        testVersion: '1',
        machineThen: {} as never,
      })
      .run();
    const benchmark = { trigger: 'manual', runId: 'e62a2a4a-f883-43a3-8585-cf4488c2d3b1' };
    database
      .update(job)
      .set({ parameters: { ...(claimed.parameters as object), benchmark } })
      .run();
    cleanUp(database, settings);
    expect(runs()).toMatchObject([{ status: 'failed' }]);

    // Killed after the cancel was saved and before the run was ended.
    database.update(benchmarkRun).set({ status: null }).run();
    database.update(job).set({ status: 'cancelled' }).run();
    database.update(jobStep).set({ status: 'failed' }).run();
    cleanUp(database, settings);
    expect(runs()).toMatchObject([{ status: 'failed' }]);
  });

  it('gives up at once on a result that it cannot read', async () => {
    says({ result: { ...answer(), stealPercent: -1 } });
    start();
    expect(await work()).toMatchObject({ status: 'failed', error: expect.stringContaining('cannot read') as string });
    expect(has('stopped')).toBe(true);
  });

  it('repeats once at most, on the next day and without the network', async () => {
    saveBenchmarkChoice(database, { machineId, key: 'network', isOn: true }, actor);
    for (const speed of [400, 410, 420]) await measure(speed, 30);
    vi.setSystemTime(new Date(Date.UTC(2027, 5, 4, 15)));
    await measure(250, 0);
    const { notBefore = 0 } = jobParametersSchema.parse(findBenchmarkJob(database, machineId)?.parameters);
    expect(new Date(notBefore).toISOString().slice(0, 10)).toBe(
      new Date(Date.UTC(2027, 5, 5)).toISOString().slice(0, 10),
    );
    vi.setSystemTime(notBefore);
    // Another value is slow for the first time now.
    says({ result: answer(400, { latency: { half: 9, most: 0.5, settings: '--iodepth=1' } }) });
    await work();
    expect(readFileSync(join(fakes, 'started'), 'utf8')).toContain('{"network":null}');
    expect(findBenchmarkJob(database, machineId)).toBeUndefined();
  });

  it('measures the network as well when the repetition falls on the night of the schedule', async () => {
    saveBenchmarkChoice(database, { machineId, key: 'network', isOn: true }, actor);
    for (const speed of [400, 410, 420]) await measure(speed, 30);
    vi.setSystemTime(new Date(Date.UTC(2027, 4, 31, 15)));
    await measure(250, 0);
    const { notBefore = 0 } = jobParametersSchema.parse(findBenchmarkJob(database, machineId)?.parameters);
    expect(new Date(notBefore).toISOString().slice(0, 10)).toBe(
      new Date(Date.UTC(2027, 5, 1)).toISOString().slice(0, 10),
    );
    vi.setSystemTime(notBefore);
    expect(await queueBenchmarkTask({ database, settings, signal, machineId })).toMatchObject({
      skipped: 'A benchmark is already waiting or running',
    });
    await work();
    expect(readFileSync(join(fakes, 'started'), 'utf8')).toContain('"limitBytes"');
  });

  it('measures the network as well when a slow run ends in the open window before the time of the schedule', async () => {
    saveBenchmarkChoice(database, { machineId, key: 'network', isOn: true }, actor);
    for (const speed of [400, 410, 420]) await measure(speed, 30);
    const timing = readSchedule(database, 'benchmark', machineId);
    const planned = findNextRun(timing, new Date(Date.UTC(2027, 4, 31)), spreadOf('benchmark', machineId));
    expect(planned?.toISOString().slice(0, 10)).toBe(new Date(Date.UTC(2027, 5, 1)).toISOString().slice(0, 10));
    vi.setSystemTime((planned?.getTime() ?? 0) - 60_000);
    await measure(250, 0);
    expect(findBenchmarkJob(database, machineId)?.parameters).toMatchObject({ benchmark: { isRepetition: false } });
  });

  it('gives up when the machine no longer responds', async () => {
    says({ lines: ['Writing the test file of 2 GB'] });
    start();
    beforeLooks.push(seesProgress, () => write('cut'));
    expect(await work()).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('ends there by itself') as string,
    });
  });

  it('does not run with an open problem of the disks', async () => {
    const values = { checkKey: 'hardware_raid', status: 'changed', severity: 'critical' } as const;
    const differences = [
      {
        id: 'md0',
        severity: 'critical',
        expected: null,
        actual: 'x',
        meaning: '',
        firstSeenAt: new Date().toISOString(),
      },
    ] as const;
    database
      .insert(checkResult)
      .values({
        machineId,
        ...values,
        actual: {},
        differences: [...differences],
        firstSeenAt: new Date(),
        checkedAt: new Date(),
      })
      .run();
    start();
    expect(await work()).toMatchObject({ status: 'skipped', error: expect.stringContaining('disks') as string });
  });

  it('never runs on the central machine, TrueNAS, network devices, storage or what Fleet only watches', () => {
    const problems = [
      add('central', { isCentral: true }),
      add('nas', { primaryRoleId: machines.trueNas.id, kind: 'dedicated' }),
      add('router', { kind: 'network_device' }),
      add('box', { kind: 'sftp' }),
      add('watched', { manageLevel: 'monitor' }),
      add('old', { lifecycle: 'retired' }),
    ].map((id) => [findBenchmarkProblem(database, id, settings) !== null, start(id).ok]);
    expect(problems.filter(([hasProblem, hasStarted]) => !hasProblem || hasStarted)).toEqual([]);
    expect(findBenchmarkProblem(database, machineId, settings)).toBeNull();
  });

  it('blocks no other job while it waits, and "Benchmark now" takes the place of one that waits', () => {
    database.transaction((transaction) => queueAfterSetup(transaction, machineId, settings));
    const waiting = findBenchmarkJob(database, machineId);
    expect(claim()).toBeUndefined();
    expect(start()).toEqual({ ok: true, jobId: waiting?.id });
    expect(startRestart(database, machineId, { actor, settings }).ok).toBe(true);
    expect(findBenchmarkJob(database, machineId)?.parameters).toMatchObject({ benchmark: { trigger: 'manual' } });
  });

  it('follows the schedule, and leaves Proxmox nodes out until the owner turns it on', async () => {
    const node = machines.addNode({ name: 'node', lifecycle: 'active', manageLevel: 'manage' }).id;
    const wayIn = { host: '100.64.0.8', port: 22, username: 'root', hostKey: 'ssh-ed25519 AAAAexample' };
    database
      .insert(sshAccess)
      .values({ machineId: node, method: 'fleet_key', status: 'working', ...wayIn })
      .run();
    const run = (id: string) => queueBenchmarkTask({ database, settings, signal, machineId: id });
    expect(await run(node)).toMatchObject({ skipped: expect.stringContaining('Proxmox') as string });
    saveBenchmarkChoice(database, { machineId: node, key: 'schedule', isOn: true }, actor);
    expect(await run(node)).toBeUndefined();
    expect(await run(machineId)).toBeUndefined();
    expect(await run(machineId)).toMatchObject({ skipped: 'A benchmark is already waiting or running' });
  });

  it('comes after a setup only when the schedule is on', () => {
    database.update(schedule).set({ enabled: false }).where(eq(schedule.taskKey, 'benchmark')).run();
    database.transaction((transaction) => queueAfterSetup(transaction, machineId, settings));
    expect(findBenchmarkJob(database, machineId)).toBeUndefined();
  });

  it('uses the network only where the traffic is known or the owner said so', () => {
    const plan = (id: string) => {
      const target = database.select().from(machine).where(eq(machine.id, id)).get();
      if (!target) throw new Error('There is no such machine');
      return planNetwork(database, target);
    };
    const used = (id: string, share: number) =>
      database
        .insert(trafficPeriod)
        .values({
          machineId: id,
          periodStart: new Date(Date.now() - day),
          periodEnd: new Date(Date.now() + day),
          bytesIn: share * 1e12,
        })
        .run();
    expect(plan(machineId).isOn).toBe(false);
    saveBenchmarkChoice(database, { machineId, key: 'network', isOn: true }, actor);
    expect(plan(machineId)).toMatchObject({ isOn: true, limitBytes: 10e9 });
    const home = add('home', { hosting: 'home', kind: 'dedicated' });
    expect(plan(home).isOn).toBe(false);
    expect(plan(add('free', { trafficUnmetered: true }))).toMatchObject({ isOn: true, limitBytes: 10e9 });
    const metered = add('metered', { trafficAllowanceTb: 1 });
    expect(plan(metered).isOn).toBe(false);
    used(metered, 0.5);
    expect(plan(metered)).toMatchObject({ isOn: true, limitBytes: 10e9 });
    const almostOut = add('almost', { trafficAllowanceTb: 0.5 });
    used(almostOut, 0.45);
    saveBenchmarkChoice(database, { machineId: almostOut, key: 'network', isOn: true }, actor);
    expect(plan(almostOut)).toMatchObject({ isOn: false, isOwnersChoice: false });
  });

  it('tells the machine the limit and the locations of the owner', async () => {
    const places = [{ name: "L'Aquila", host: 'speed.example.dev', firstPort: 5201, lastPort: 5202 }];
    saveBenchmarkSettings(database, { limitGigabytes: 2, places }, actor);
    saveBenchmarkChoice(database, { machineId, key: 'network', isOn: true }, actor);
    start();
    await work();
    expect(readFileSync(join(fakes, 'started'), 'utf8')).toContain(
      JSON.stringify({ network: { limitBytes: 2e9, places } }),
    );
  });

  it('starts with a script that a shell can read, and cleans up when systemd refuses', () => {
    const script = startScript(settings, { network: null });
    execFileSync('sh', ['-n'], { input: script });
    expect(script).toContain('ExecStopPost=/bin/rm -rf /run/fleet-benchmark');
    expect(script).toContain('RuntimeMaxSec=900');
  });
});
