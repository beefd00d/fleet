import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { job, jobStep } from '../../src/server/database/schema';
import { claimJob, failInterruptedJobs } from '../../src/server/jobs/claimJob';
import { runJob } from '../../src/worker/runJob';
import { createDatabase, prepareMachines } from '../testDatabase';

const knownTypes = ['example'];

let database: Database;
let machineIds: [string, string];
beforeEach(async () => {
  database = await createDatabase();
  const { addMachine } = prepareMachines(database);
  machineIds = [addMachine().id, addMachine().id];
});

let clock = 1_000_000;
const queue = (values: Partial<typeof job.$inferInsert> = {}) =>
  database
    .insert(job)
    .values({ type: 'example', createdAt: new Date(clock++), ...values })
    .returning()
    .get();
const statusOf = (id: string) => database.select().from(job).where(eq(job.id, id)).get()?.status;

describe('claimJob', () => {
  it('takes the oldest job once', () => {
    const [first, second] = [queue(), queue()];
    expect(claimJob(database, knownTypes)).toMatchObject({ id: first.id, status: 'running' });
    expect(claimJob(database, knownTypes)?.id).toBe(second.id);
    expect(claimJob(database, knownTypes)).toBeUndefined();
  });

  it('leaves a job of an unknown type in the queue', () => {
    const { id } = queue({ type: 'from_a_newer_version' });
    expect(claimJob(database, knownTypes)).toBeUndefined();
    expect(claimJob(database, [])).toBeUndefined();
    expect(statusOf(id)).toBe('queued');
  });

  it('never runs two jobs on one machine, and does not let one machine hold up another', () => {
    const [busy, free] = machineIds;
    queue({ machineId: busy });
    const waiting = queue({ machineId: busy });
    const elsewhere = queue({ machineId: free });
    claimJob(database, knownTypes);
    expect(claimJob(database, knownTypes)?.id).toBe(elsewhere.id);
    expect(claimJob(database, knownTypes)).toBeUndefined();
    expect(() => database.update(job).set({ status: 'running' }).where(eq(job.id, waiting.id)).run()).toThrow(/UNIQUE/);
  });

  it('takes a job without a machine while another one runs', () => {
    queue();
    const second = queue();
    claimJob(database, knownTypes);
    expect(claimJob(database, knownTypes)?.id).toBe(second.id);
  });
});

describe('failInterruptedJobs', () => {
  it('ends what the last worker left, with its running step', () => {
    const { id } = queue({ machineId: machineIds[0] });
    const waiting = queue({ machineId: machineIds[0] });
    claimJob(database, knownTypes);
    database
      .insert(jobStep)
      .values([
        { jobId: id, order: 1, key: 'preflight', status: 'succeeded' },
        { jobId: id, order: 2, key: 'base', status: 'running' },
      ])
      .run();
    expect(failInterruptedJobs(database)).toBe(1);
    expect(statusOf(id)).toBe('failed');
    expect(statusOf(waiting.id)).toBe('queued');
    expect(database.select().from(jobStep).orderBy(jobStep.order).all()).toMatchObject([
      { status: 'succeeded', error: null },
      { status: 'failed', error: expect.stringContaining('worker stopped') as string },
    ]);
    expect(failInterruptedJobs(database)).toBe(0);
  });
});

describe('runJob', () => {
  const claimNext = () => {
    const claimed = claimJob(database, knownTypes);
    if (!claimed) throw new Error('There is no job');
    return claimed;
  };
  const { signal } = new AbortController();

  it('saves that a job succeeded or failed', async () => {
    const [good, bad] = [queue(), queue()];
    await runJob(database, claimNext(), { example: () => Promise.resolve() }, signal);
    await runJob(database, claimNext(), { example: () => Promise.reject(new Error('No')) }, signal);
    expect([statusOf(good.id), statusOf(bad.id)]).toEqual(['succeeded', 'failed']);
  });

  it('does not overwrite a job that was cancelled while it ran', async () => {
    const { id } = queue();
    const cancel = () => {
      database.update(job).set({ status: 'cancelled' }).where(eq(job.id, id)).run();
      return Promise.resolve();
    };
    await runJob(database, claimNext(), { example: cancel }, signal);
    expect(statusOf(id)).toBe('cancelled');
  });
});
