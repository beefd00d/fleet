import { expect, it, vi } from 'vitest';
import type { Transaction } from '../../src/server/database/connection';
import { setting } from '../../src/server/database/schema';
import { saveFinding } from '../../src/worker/saveFinding';
import type { JobContext } from '../../src/worker/jobContext';
import { createDatabase } from '../testDatabase';

const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
const save = (transaction: Transaction) => {
  transaction.insert(setting).values({ key: 'finding', value: 'saved' }).run();
};

it('saves after the job was stopped, and does not fail because of that', async () => {
  const database = await createDatabase();
  await saveFinding({ database, signal: AbortSignal.abort() } as JobContext, save);
  expect(database.select().from(setting).all()).toHaveLength(1);
});

it('tries a last time when the job is stopped while it waits for space', async () => {
  const database = await createDatabase();
  const stopping = new AbortController();
  const attempt = vi.fn(save).mockImplementationOnce(() => {
    throw full;
  });
  const saving = saveFinding({ database, signal: stopping.signal } as JobContext, attempt);
  stopping.abort();
  await saving;
  expect(attempt).toHaveBeenCalledTimes(2);
  expect(database.select().from(setting).all()).toHaveLength(1);
});

it('gives up with the reason when there is still no space at the last time', async () => {
  const database = await createDatabase();
  const context = { database, signal: AbortSignal.abort() } as JobContext;
  await expect(
    saveFinding(context, () => {
      throw full;
    }),
  ).rejects.toThrow('full');
});
