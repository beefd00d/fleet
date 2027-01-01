import type { Transaction } from '../server/database/connection';
import { saveWhenPossible } from '../server/saveWhenPossible';
import type { JobContext } from './jobContext';

const retryMilliseconds = 1000;

/**
 * Saves what a step has found out or changed about the logins of a machine. With a full disk the step waits for space
 * instead of failing: without the row Fleet would use a login that the machine no longer accepts, and be locked out.
 * When the job is stopped meanwhile, it is tried a last time. What was saved never fails because of the stop, so that a
 * second finding that belongs to the first is saved too.
 */
export async function saveFinding(
  { database, signal }: Pick<JobContext, 'database' | 'signal'>,
  save: (transaction: Transaction) => void,
) {
  const saveNow = () => {
    database.transaction(save, { behavior: 'immediate' });
    return true;
  };
  const isSaved = await saveWhenPossible(saveNow, signal, retryMilliseconds);
  if (!isSaved) saveNow();
}
