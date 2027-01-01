import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { job, jobStep, setting } from '../../src/server/database/schema';
import { cancelJob, runJobAgain } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { readJob, readJobLog } from '../../src/server/jobs/readJobs';
import { isLoginLeft, queueLogin, readQueuedLogin } from '../../src/server/secrets/queuedLogins';
import { parseWorkerSettings, queuedLoginsDirectoryIn, type WorkerSettings } from '../../src/server/settings';
import {
  lookAgainIn,
  skipped,
  StepFailure,
  succeeded,
  succeededWith,
  type JobContext,
  type Step,
} from '../../src/worker/jobContext';
import type { JobDefinition } from '../../src/worker/jobDefinitions';
import { runCommand } from '../../src/worker/runCommand';
import { runJob } from '../../src/worker/runJob';
import { saveAccess } from '../../src/server/ssh/access';
import { cleanUp, eraseLeftLogins } from '../../src/worker/cleanUp';
import { jobDiskFullProblem, type Login } from '../../src/shared';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const type = 'set_up_machine';
const actor = 'owner@example.dev';

let database: Database;
let settings: WorkerSettings;
let machineId: string;
let accessId: string;
beforeEach(async () => {
  database = await createDatabase();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a1'.repeat(32),
  });
  machineId = prepareMachines(database).addMachine({ name: 'atlas' }).id;
  const way = { machineId, host: '192.0.2.10', port: 22, username: 'root' };
  accessId = saveAccess(database, way, { method: 'fleet_key', status: 'working', hostKey: null }).id;
});

function queue(keys: string[]) {
  const { id } = database.insert(job).values({ type, machineId, parameters: { accessId } }).returning().get();
  database
    .insert(jobStep)
    .values(keys.map((key, order) => ({ jobId: id, key, order })))
    .run();
  return id;
}

function run(
  steps: Record<string, Step>,
  options: { stopping?: AbortSignal } & Pick<JobDefinition, 'begin' | 'end' | 'optionalSteps'> = {},
) {
  const claimed = claimJob(database, [type]);
  if (!claimed) throw new Error('There is no job');
  return runJob(claimed, {
    database,
    settings,
    definitions: {
      [type]: {
        steps,
        ...(options.begin && { begin: options.begin }),
        ...(options.end && { end: options.end }),
        ...(options.optionalSteps && { optionalSteps: options.optionalSteps }),
      },
    },
    stopping: options.stopping ?? new AbortController().signal,
  });
}

const read = (id: string) => {
  const page = readJob(database, id, settings);
  if (!page) throw new Error('There is no job');
  return page;
};
const waitForAbort = ({ signal }: JobContext) =>
  new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)));

describe('runJob', () => {
  it('runs the steps in order, and a skipped one does not fail the job', async () => {
    const id = queue(['first', 'second', 'third']);
    const order: string[] = [];
    const add = (name: string) => () => {
      order.push(name);
      return Promise.resolve(succeeded);
    };
    const end = vi.fn();
    await run(
      { first: add('first'), second: () => Promise.resolve(skipped('Not connected yet')), third: add('third') },
      { end },
    );
    expect(order).toEqual(['first', 'third']);
    expect(read(id)).toMatchObject({
      state: 'succeeded',
      isActive: false,
      canRunAgain: true,
      steps: [{ state: 'succeeded' }, { state: 'skipped', note: 'Not connected yet' }, { state: 'succeeded' }],
    });
    expect(end).toHaveBeenCalledOnce();
  });

  it('stops at a failure, continues there, and keeps the output of both tries', async () => {
    const id = queue(['first', 'second', 'third']);
    const first = vi.fn(() => Promise.resolve(succeeded));
    const fail: Step = ({ log }) => {
      log('one\ntwo');
      return Promise.reject(new StepFailure('It broke'));
    };
    await run({ first, second: fail });
    expect(read(id)).toMatchObject({
      state: 'failed',
      steps: [{ state: 'succeeded' }, { state: 'failed', note: 'It broke' }, { state: 'pending' }],
    });
    const before = readJobLog(database, id, null);
    expect(before.lines.map(({ text }) => text)).toEqual(['one', 'two', 'It broke']);

    const repetition = { jobId: id, login: null, tryAnyway: false };
    expect(runJobAgain(database, repetition, { actor, settings })).toEqual({ ok: true, jobId: id });
    expect(runJobAgain(database, repetition, { actor, settings })).toMatchObject({ ok: false });
    const work: Step = ({ log }) => {
      log('ünï\0 🚀');
      return Promise.resolve(succeeded);
    };
    await run({ first, second: work, third: work });
    expect(first).toHaveBeenCalledOnce();
    expect(read(id).state).toBe('succeeded');
    const after = readJobLog(database, id, before.cursor);
    expect(after.lines).toEqual([
      { stepKey: 'second', text: expect.stringContaining('Run again') as string },
      { stepKey: 'second', text: 'ünï 🚀' },
      { stepKey: 'third', text: 'ünï 🚀' },
    ]);
    expect(readJobLog(database, id, after.cursor)).toEqual({
      lines: [],
      cursor: after.cursor,
      hasMore: false,
    });
  });

  it('gives a long log in parts, without losing or repeating a line', async () => {
    const id = queue(['first', 'second', 'third']);
    // A character outside of the basic plane counts differently in SQLite and JavaScript.
    const linesOf = (name: string) =>
      Array.from({ length: 6000 }, (_, index) => `${name} 🚀 ${index} ${'x'.repeat(80)}`);
    const write =
      (name: string): Step =>
      ({ log }) => {
        log(linesOf(name).join('\n'));
        return Promise.resolve(succeeded);
      };
    await run({ first: write('first'), second: write('second'), third: write('third') });
    const texts: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    let hasMore = true;
    while (hasMore) {
      const part = readJobLog(database, id, cursor);
      texts.push(...part.lines.map(({ text }) => text));
      sizes.push(part.lines.reduce((sum, { text }) => sum + text.length, 0));
      ({ cursor, hasMore } = part);
    }
    expect(texts).toEqual([...linesOf('first'), ...linesOf('second'), ...linesOf('third')]);
    expect(sizes.length).toBeGreaterThan(2);
    expect(Math.max(...sizes)).toBeLessThan(550_000);
  });

  it('counts lines without text too', async () => {
    const id = queue(['first', 'second']);
    await run({
      first: ({ log }) => {
        log('\n'.repeat(24_999));
        return Promise.resolve(succeeded);
      },
      second: ({ log }) => {
        log('The end');
        return Promise.resolve(succeeded);
      },
    });
    const parts = [readJobLog(database, id, null)];
    while (parts.at(-1)?.hasMore) parts.push(readJobLog(database, id, parts.at(-1)?.cursor ?? null));
    expect(parts.map(({ lines }) => lines.length)).toEqual([10_000, 10_000, 5001]);
    expect(parts.at(-1)?.lines.at(-1)).toEqual({ stepKey: 'second', text: 'The end' });
  });

  it('makes a new job when the old one had succeeded', async () => {
    const id = queue(['read_host_key']);
    await run({ read_host_key: () => Promise.resolve(succeeded) });
    const result = runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, { actor, settings });
    expect(result.ok && result.jobId).not.toBe(id);
    expect(read(id).state).toBe('succeeded');
  });

  it('goes on after a failure of the step that may fail, and keeps the reason without secrets', async () => {
    const id = queue(['first', 'second']);
    const fail: Step = ({ protectSecret }) => {
      protectSecret('hidden-word');
      return Promise.reject(new StepFailure('Refused: hidden-word'));
    };
    await run({ first: fail, second: () => Promise.resolve(succeeded) }, { optionalSteps: ['first'] });
    expect(read(id)).toMatchObject({
      state: 'succeeded',
      steps: [{ state: 'skipped', note: /went on without it. Refused/ }, { state: 'succeeded' }],
    });
    const { parameters } = database.select().from(job).where(eq(job.id, id)).get() ?? {};
    expect(parameters?.optionalStepProblems).toEqual({ first: expect.stringContaining('Refused') as string });
    expect(read(id).withoutSteps).toEqual([expect.objectContaining({ key: 'first' })]);
    expect(JSON.stringify([parameters, read(id)])).not.toContain('hidden-word');
  });

  it('keeps the reason of each step that may fail, and forgets one that worked the next time', async () => {
    const id = queue(['first', 'second', 'third']);
    const fail: Step = () => Promise.reject(new StepFailure('Refused'));
    const work: Step = () => Promise.resolve(succeeded);
    const optionalSteps = ['first', 'second'];
    const problems = () => database.select().from(job).where(eq(job.id, id)).get()?.parameters;
    await run({ first: fail, second: fail, third: fail }, { optionalSteps });
    expect(problems()).toMatchObject({ optionalStepProblems: { first: 'Refused', second: 'Refused' } });
    expect(read(id)).toMatchObject({ state: 'failed', withoutSteps: [] });
    expect(runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, { actor, settings })).toMatchObject({
      ok: true,
    });
    await run({ first: work, second: fail, third: work }, { optionalSteps });
    expect(read(id)).toMatchObject({ state: 'succeeded', withoutSteps: [{ key: 'second', problem: 'Refused' }] });
  });

  it('does not take a cancelled job or a stopped worker for a failure that may happen', async () => {
    const next = vi.fn(() => Promise.resolve(succeeded));
    const cancelled = queue(['first', 'second']);
    const running = run({ first: waitForAbort, second: next }, { optionalSteps: ['first'] });
    await vi.waitFor(() => expect(read(cancelled).steps[0]?.state).toBe('running'));
    cancelJob(database, cancelled, { actor, settings });
    await running;
    expect(read(cancelled)).toMatchObject({ state: 'cancelled', steps: [{ state: 'failed' }, { state: 'pending' }] });

    const stopped = queue(['first', 'second']);
    const stopping = new AbortController();
    const stoppedRun = run(
      { first: waitForAbort, second: next },
      { optionalSteps: ['first'], stopping: stopping.signal },
    );
    stopping.abort();
    await stoppedRun;
    expect(read(stopped)).toMatchObject({
      state: 'interrupted',
      steps: [{ state: 'interrupted' }, { state: 'pending' }],
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('stops a step when the owner cancels the job', async () => {
    const id = queue(['first', 'second']);
    const running = run({ first: waitForAbort });
    await vi.waitFor(() => expect(read(id).steps[0]?.state).toBe('running'));
    expect(cancelJob(database, id, { actor, settings })).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ state: 'cancelled', isActive: true, canCancel: false, canRunAgain: false });
    await running;
    expect(read(id)).toMatchObject({ state: 'cancelled', isActive: false, canRunAgain: true });
    expect(read(id).steps).toMatchObject([{ state: 'failed', note: /Cancelled/ }, { state: 'pending' }]);
    expect(cancelJob(database, id, { actor, settings })).toMatchObject({ ok: false });
  });

  it('shows a job as interrupted when the worker stops', async () => {
    const id = queue(['first', 'second']);
    const stopping = new AbortController();
    const running = run({ first: waitForAbort }, { stopping: stopping.signal });
    stopping.abort();
    await running;
    expect(read(id)).toMatchObject({
      state: 'interrupted',
      canRunAgain: true,
      steps: [{ state: 'interrupted' }, { state: 'pending' }],
    });
  });

  it('never stores a known secret, in the output or in the reason', async () => {
    const id = queue(['first']);
    await run({
      first: ({ log, protectSecret }) => {
        protectSecret('open sesame');
        log('The password is open sesame, and the key tskey-auth-kExample1CNTRL-abcdefgh');
        return Promise.reject(new StepFailure('open sesame was refused'));
      },
    });
    const stored = JSON.stringify(database.select().from(jobStep).where(eq(jobStep.jobId, id)).all());
    expect(stored).not.toContain('open sesame');
    expect(stored).not.toContain('tskey-');
    expect(read(id).steps[0]?.note).toBe('[hidden] was refused');
  });

  it('saves the end of a job when the disk has room again', async () => {
    const id = queue(['first']);
    // A trigger stands in for a full disk: every change of the job fails until it is gone.
    database.$client.exec(
      "create trigger full_disk before update of status on job when new.status = 'succeeded' begin select raise(abort, 'database or disk is full'); end",
    );
    const running = run({ first: () => Promise.resolve(succeeded) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(read(id).state).toBe('running');
    database.$client.exec('drop trigger full_disk');
    await running;
    expect(read(id).state).toBe('succeeded');
  });

  it('fails in plain words when a step finds the disk full, and saves all of it once there is space', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => log.mockRestore());
    const id = queue(['first', 'second']);
    const connection = database.$client;
    const second = vi.fn(() => Promise.resolve(succeeded));
    const fillDisk: Step = (context) => {
      context.log('x'.repeat(1500).concat('\n').repeat(100));
      // SQLite's own limit gives the error of a full disk.
      connection.pragma(`max_page_count = ${connection.pragma('page_count', { simple: true }) as number}`);
      for (let count = 0; ; count += 1) {
        database
          .insert(setting)
          .values({ key: `filler-${count}`, value: 'x'.repeat(500) })
          .run();
      }
    };
    const running = run({ first: fillDisk, second });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(read(id)).toMatchObject({ state: 'running', steps: [{ state: 'running' }, { state: 'pending' }] });
    expect(readJobLog(database, id, null).lines).toEqual([]);
    const problems = log.mock.calls.filter(([line]) => String(line).includes('could not be saved'));
    expect(problems).toHaveLength(2);

    connection.pragma('max_page_count = 1000000');
    await running;
    expect(read(id)).toMatchObject({ state: 'failed', canRunAgain: true });
    expect(read(id).steps[0]).toMatchObject({ state: 'failed', note: jobDiskFullProblem });
    expect(readJobLog(database, id, null).lines.length).toBeGreaterThan(100);
    expect(second).not.toHaveBeenCalled();
  });

  it('writes one line about output that cannot be saved while a step goes on', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => log.mockRestore());
    const id = queue(['first']);
    database.$client.exec(
      "create trigger full_disk before update of output on job_step begin select raise(abort, 'database or disk is full'); end",
    );
    await run({
      first: async (context) => {
        context.log('one');
        await new Promise((resolve) => setTimeout(resolve, 1000));
        database.$client.exec('drop trigger full_disk');
        return succeeded;
      },
    });
    expect(log.mock.calls.filter(([line]) => String(line).includes('output of a step could not'))).toHaveLength(1);
    expect(readJobLog(database, id, null).lines).toHaveLength(1);
  });

  it('fails in plain words when the disk is full before the first step', async () => {
    const id = queue(['first']);
    const first = vi.fn(() => Promise.resolve(succeeded));
    const begin = () => {
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    };
    await run({ first }, { begin });
    expect(read(id)).toMatchObject({ state: 'failed', steps: [{ state: 'failed', note: jobDiskFullProblem }] });
    expect(first).not.toHaveBeenCalled();
  });
});

describe('a step that looks again later', () => {
  const minute = 60_000;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
  });
  const passTime = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds);

  it('leaves its place to other jobs, and goes on with the same step', async () => {
    const id = queue(['first', 'second', 'third']);
    const first = vi.fn(() => Promise.resolve(succeeded));
    const starts: Date[] = [];
    const second: Step = ({ startedAt, log }) => {
      starts.push(startedAt);
      log(`Look ${starts.length}`);
      return Promise.resolve(starts.length < 3 ? lookAgainIn(minute, 'Not there yet') : succeededWith('It is there'));
    };
    const steps = { first, second, third: () => Promise.resolve(succeeded) };
    await run(steps);
    expect(read(id)).toMatchObject({ state: 'running', isActive: true });
    expect(read(id).steps).toMatchObject([
      { state: 'succeeded' },
      { state: 'running', note: 'Not there yet', finishedAt: null },
      { state: 'pending' },
    ]);
    const startedAt = () => database.select().from(job).where(eq(job.id, id)).get()?.startedAt;
    const begun = startedAt();
    expect(claimJob(database, [type])).toBeUndefined();
    // The machine is free meanwhile, and the job in between is not the one that waits.
    const other = queue(['first']);
    await run({ first });
    expect(read(other).state).toBe('succeeded');

    for (let look = 0; look < 2; look += 1) {
      passTime(minute);
      await run(steps);
    }
    expect(read(id)).toMatchObject({ state: 'succeeded' });
    expect(read(id).steps[1]).toMatchObject({ state: 'succeeded', note: 'It is there' });
    expect(new Set(starts.map(Number)).size).toBe(1);
    expect(startedAt()).toEqual(begun);
    expect(first).toHaveBeenCalledTimes(2);
    expect(readJobLog(database, id, null).lines.map(({ text }) => text)).toEqual(['Look 1', 'Look 2', 'Look 3']);
  });

  it('can be cancelled while it waits and while it looks', async () => {
    const options = { actor, settings };
    const id = queue(['first']);
    const first: Step = () => Promise.resolve(lookAgainIn(minute, 'Not there yet'));
    await run({ first });
    expect(cancelJob(database, id, options)).toEqual({ ok: true });
    expect(read(id)).toMatchObject({ state: 'cancelled', isActive: false, steps: [{ state: 'failed' }] });
    passTime(minute);
    expect(claimJob(database, [type])).toBeUndefined();

    const looking = queue(['first']);
    await run({
      first: (context) => {
        cancelJob(database, looking, options);
        return first(context);
      },
    });
    expect(read(looking)).toMatchObject({ state: 'cancelled', isActive: false, steps: [{ state: 'failed' }] });
    expect(claimJob(database, [type])).toBeUndefined();
  });
});

describe('runCommand', () => {
  const options = { environment: { PATH: process.env.PATH ?? '' }, signal: new AbortController().signal };

  it('hands over input and a secret, and gives back output and code', async () => {
    const script = 'cat; read -r secret <&3; echo "$secret"; echo problem >&2; exit 3';
    const result = await runCommand('sh', ['-c', script], { ...options, input: 'one\n', secret: 'two\n' });
    expect(result).toEqual({
      code: 3,
      output: 'one\ntwo',
      problems: 'problem',
      hasTimedOut: false,
      firstOutputAfter: expect.any(Number) as number,
    });
  });

  it('gives the program nothing of the environment of the worker', async () => {
    vi.stubEnv('FLEET_SECRET_KEY', 'secret');
    const { output } = await runCommand('env', [], options);
    expect(output).not.toContain('FLEET_SECRET_KEY');
  });

  it('ends the program and what it started', async () => {
    const stopping = new AbortController();
    const running = runCommand('sh', ['-c', 'sleep 60 & sleep 60'], { ...options, signal: stopping.signal });
    setTimeout(() => stopping.abort(), 100);
    await expect(running).rejects.toThrow();
  });

  it('kills what ignores the request to end', async () => {
    const stopping = new AbortController();
    const file = join(createTemporaryDirectory(), 'process');
    const stubborn = `sh -c 'trap "" TERM; echo $$ > ${file}; while :; do sleep 1; done' & wait`;
    const running = runCommand('sh', ['-c', stubborn], { ...options, signal: stopping.signal });
    await vi.waitFor(() => expect(existsSync(file) && readFileSync(file, 'utf8')).toMatch(/\d/), 5000);
    stopping.abort();
    await expect(running).rejects.toThrow();
    await vi.waitFor(() => expect(() => process.kill(Number(readFileSync(file, 'utf8')), 0)).toThrow(), 5000);
  });

  it('does not wait for something that lives on with its files open', async () => {
    const start = Date.now();
    await runCommand('sh', ['-c', 'sleep 20 & exit 0'], options);
    expect(Date.now() - start).toBeLessThan(10_000);
  }, 15_000);

  it('rejects when the program does not exist', async () => {
    await expect(runCommand('there-is-no-such-program', [], options)).rejects.toThrow(/ENOENT/);
  });

  it('stops a command that says more than it may, also when its lines are only passed on', async () => {
    const lines: string[] = [];
    const limits = { mostOutputBytes: 100_000, onLine: (line: string) => lines.push(line) };
    const result = await runCommand('sh', ['-c', 'echo first; exec cat /dev/zero'], { ...options, ...limits });
    expect(result.problems).toContain('The answer is too long');
    expect(lines[0]).toBe('first');
  });
});

it('starts no job while an update runs', () => {
  queue(['first']);
  const request = { version: '1.0.0', requestedAt: new Date().toISOString(), isRunning: true, problem: null };
  database.insert(setting).values({ key: 'fleet_update', value: request }).run();
  expect(claimJob(database, [type])).toBeUndefined();
});

describe('the login of a job', () => {
  const login: Login = { method: 'password', password: 'correct horse', sudoPassword: null };
  const directory = () => queuedLoginsDirectoryIn(settings.FLEET_DATA_DIRECTORY);
  const runOf = (id: string) => {
    const row = database.select().from(job).where(eq(job.id, id)).get();
    if (!row) throw new Error('There is no job');
    return row;
  };
  const queueWithLogin = (keys: string[]) => {
    const id = queue(keys);
    queueLogin(settings, runOf(id), login);
    expect(readdirSync(directory())).toHaveLength(1);
    return id;
  };
  const refuse = (status: string) =>
    database.$client.exec(`CREATE TRIGGER full BEFORE UPDATE OF status ON job_step WHEN NEW.status = '${status}'
      BEGIN SELECT RAISE(ABORT, 'full'); END`);

  it('is erased while the end of a job that failed outside its steps cannot be saved', async () => {
    const id = queueWithLogin(['first']);
    database.update(job).set({ status: 'running' }).where(eq(job.id, id)).run();
    // The mark that the step runs cannot be saved, and then not the end of the job.
    refuse('running');
    database.$client.exec(`CREATE TRIGGER end BEFORE UPDATE OF status ON job BEGIN SELECT RAISE(ABORT, 'full'); END`);
    const stopping = new AbortController();
    const claimed = runOf(id);
    const ending = runJob(claimed, {
      database,
      settings,
      definitions: { [type]: { steps: {} } },
      stopping: stopping.signal,
    });
    await vi.waitFor(() => expect(readdirSync(directory())).toEqual([]), { timeout: 500 });
    stopping.abort();
    await ending;
  });

  it('is erased when the worker stops between two steps', async () => {
    queueWithLogin(['first', 'second']);
    const stopping = new AbortController();
    const first: Step = () => {
      stopping.abort();
      return Promise.resolve(succeeded);
    };
    await run({ first, second: () => Promise.resolve(succeeded) }, { stopping: stopping.signal });
    expect(readdirSync(directory())).toEqual([]);
  });

  it('hides no reason of a failure when it cannot be erased, and is erased later', async () => {
    const id = queueWithLogin(['first']);
    chmodSync(directory(), 0o500);
    onTestFinished(() => chmodSync(directory(), 0o700));
    await run({ first: () => Promise.reject(new StepFailure('It broke')) });
    expect(read(id)).toMatchObject({ state: 'failed', steps: [{ note: 'It broke' }] });
    expect(readdirSync(directory())).toHaveLength(1);
    expect(isLoginLeft(settings, runOf(id))).toBe(true);
    expect(() => eraseLeftLogins(database, settings)).not.toThrow();
    chmodSync(directory(), 0o700);
    eraseLeftLogins(database, settings);
    expect(isLoginLeft(settings, runOf(id))).toBe(false);
  });

  it('of the next run stays when the last run still ends', async () => {
    const id = queueWithLogin(['first']);
    let hasRunAgain = false;
    // As the page does it between the save of the failure and the end of `runJob`.
    const end = () =>
      queueMicrotask(() => {
        hasRunAgain = runJobAgain(database, { jobId: id, login: null, tryAnyway: true }, { actor, settings }).ok;
        queueLogin(settings, runOf(id), login);
      });
    await run({ first: () => Promise.reject(new StepFailure('It broke')) }, { end });
    expect(hasRunAgain).toBe(true);
    expect(readQueuedLogin(settings, runOf(id))).toEqual(login);
  });

  it('is erased by the worker when no job needs it, also what was cut off while it was written', () => {
    const id = queueWithLogin(['first']);
    const [kept = ''] = readdirSync(directory());
    writeFileSync(join(directory(), `${crypto.randomUUID()}.1`), 'x');
    writeFileSync(join(directory(), `${kept}.new`), 'x');
    eraseLeftLogins(database, settings);
    expect(readdirSync(directory())).toEqual([kept]);
    database.update(job).set({ status: 'running' }).where(eq(job.id, id)).run();
    eraseLeftLogins(database, settings);
    expect(readdirSync(directory())).toEqual([kept]);
  });

  it('stays while the web process has not saved its job yet', () => {
    queueWithLogin(['first']);
    const web = openDatabase(database.$client.name);
    onTestFinished(() => void web.$client.close());
    web.$client.exec('BEGIN IMMEDIATE');
    const name = `${crypto.randomUUID()}.1`;
    writeFileSync(join(directory(), name), 'x');
    const log = vi.spyOn(process.stdout, 'write');
    const lockWait = database.$client.pragma('busy_timeout');
    const start = Date.now();
    eraseLeftLogins(database, settings);
    // The whole worker stands still in the meantime.
    expect(Date.now() - start).toBeLessThan(1000);
    expect(database.$client.pragma('busy_timeout')).toEqual(lockWait);
    expect(readdirSync(directory())).toContain(name);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
    web.$client.exec('ROLLBACK');
    eraseLeftLogins(database, settings);
    expect(readdirSync(directory())).not.toContain(name);
  });

  it('is erased although something before it cannot be, and a cancel works without erasing', () => {
    const id = queueWithLogin(['first']);
    mkdirSync(join(directory(), '0-folder'));
    writeFileSync(join(directory(), 'z.1'), 'x');
    eraseLeftLogins(database, settings);
    expect(readdirSync(directory())).not.toContain('z.1');
    chmodSync(directory(), 0o500);
    onTestFinished(() => chmodSync(directory(), 0o700));
    expect(cancelJob(database, id, { actor, settings })).toEqual({ ok: true });
  });

  it('of a killed worker is erased at the start, also when a full disk keeps the job from ending', () => {
    const id = queueWithLogin(['first']);
    database.update(job).set({ status: 'running' }).where(eq(job.id, id)).run();
    database.$client.exec(`CREATE TRIGGER full BEFORE UPDATE ON job BEGIN SELECT RAISE(ABORT, 'full'); END`);
    expect(() => cleanUp(database, settings)).toThrow('full');
    expect(readdirSync(directory())).toEqual([]);
    database.$client.exec('DROP TRIGGER full');
    expect(cleanUp(database, settings)).toBe(1);
    expect(read(id).state).toBe('interrupted');
  });
});
