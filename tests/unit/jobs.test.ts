import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { job, jobStep } from '../../src/server/database/schema';
import { claimJob, endInterruptedJobs, interruptedNote } from '../../src/server/jobs/claimJob';
import { readJobProgress } from '../../src/server/jobs/readJobProgress';
import { isJobRunning } from '../../src/server/jobs/runningJobs';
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

describe('endInterruptedJobs', () => {
  const addSteps = (jobId: string, statuses: (typeof jobStep.$inferInsert)['status'][]) =>
    database
      .insert(jobStep)
      .values(statuses.map((status, order) => ({ jobId, order, key: `step-${order}`, status })))
      .run();
  const stepsOf = (jobId: string) =>
    database.select().from(jobStep).where(eq(jobStep.jobId, jobId)).orderBy(jobStep.order).all();
  const end = () => {
    const ended: string[] = [];
    endInterruptedJobs(database, (_, { id }) => ended.push(id));
    return ended;
  };

  it('ends what the last worker left, with its running step', () => {
    const { id } = queue({ machineId: machineIds[0] });
    const waiting = queue({ machineId: machineIds[0] });
    claimJob(database, knownTypes);
    addSteps(id, ['succeeded', 'running', 'pending']);
    expect(end()).toEqual([id]);
    expect(statusOf(id)).toBe('failed');
    expect(statusOf(waiting.id)).toBe('queued');
    expect(stepsOf(id)).toMatchObject([
      { status: 'succeeded', error: null },
      { status: 'failed', error: interruptedNote },
      { status: 'pending', error: null },
    ]);
    expect(end()).toEqual([]);
  });

  it('marks the next step when the worker stopped between two', () => {
    const { id } = queue();
    claimJob(database, knownTypes);
    addSteps(id, ['succeeded', 'pending']);
    end();
    expect(stepsOf(id)[1]).toMatchObject({ status: 'failed', error: interruptedNote });
  });

  it('finishes a job whose steps had all ended', () => {
    const { id } = queue();
    claimJob(database, knownTypes);
    addSteps(id, ['succeeded', 'skipped']);
    end();
    expect(statusOf(id)).toBe('succeeded');
  });

  it('keeps a job cancelled that the last worker had not let go of', () => {
    const { id } = queue({ machineId: machineIds[0], status: 'cancelled' });
    addSteps(id, ['running']);
    expect(isJobRunning(database)).toBe(true);
    const waiting = queue({ machineId: machineIds[0] });
    expect(claimJob(database, knownTypes)).toBeUndefined();
    expect(end()).toEqual([id]);
    expect(statusOf(id)).toBe('cancelled');
    expect(isJobRunning(database)).toBe(false);
    expect(claimJob(database, knownTypes)?.id).toBe(waiting.id);
  });
});

describe('readJobProgress', () => {
  const lastEnd = () => readJobProgress(database).lastEnd;
  const end = (id: string, finishedAt: Date | null) =>
    database
      .update(job)
      .set({ status: finishedAt ? 'succeeded' : 'queued', finishedAt })
      .where(eq(job.id, id))
      .run();

  it('says whether a job waits or runs', () => {
    expect(readJobProgress(database).hasUnfinished).toBe(false);
    const { id } = queue();
    expect(readJobProgress(database).hasUnfinished).toBe(true);
    claimJob(database, knownTypes);
    expect(readJobProgress(database).hasUnfinished).toBe(true);
    end(id, new Date());
    expect(readJobProgress(database).hasUnfinished).toBe(false);
  });

  it('differs after every end of a step or a job, and not before', () => {
    const at = new Date();
    const [first, second] = [queue(), queue()];
    const seen = [lastEnd()];
    const step = database.insert(jobStep).values({ jobId: first.id, order: 0, key: 'example' }).returning().get();
    claimJob(database, knownTypes);
    expect(lastEnd()).toBe(seen[0]);
    // The job goes on, such as while it waits for DNS.
    database.update(jobStep).set({ status: 'succeeded', finishedAt: at }).where(eq(jobStep.id, step.id)).run();
    seen.push(lastEnd());
    end(first.id, at);
    seen.push(lastEnd());
    // In the same millisecond.
    end(second.id, at);
    seen.push(lastEnd());
    end(first.id, null);
    end(first.id, new Date(at.getTime() + 1));
    seen.push(lastEnd());
    expect(new Set(seen).size).toBe(seen.length);
  });
});
